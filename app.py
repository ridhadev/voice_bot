import os
import base64
import tempfile
import json
import urllib.request
import urllib.error
from flask import Flask, request, jsonify, render_template
from flask_cors import CORS
from openai import OpenAI
from io import BytesIO
from dotenv import load_dotenv

load_dotenv()

app = Flask(__name__)
CORS(app)


def env_flag(name: str, default: str = "0") -> bool:
    return os.getenv(name, default).strip().lower() in ("1", "true", "yes", "on")


def build_openai_client() -> OpenAI:
    # Proxy misconfiguration can intermittently break OpenAI calls with ProxyError 403.
    # Default to bypassing system proxy unless explicitly enabled.
    if env_flag("OPENAI_USE_SYSTEM_PROXY", "0"):
        return OpenAI(api_key=os.getenv("OPENAI_API_KEY"), timeout=60, max_retries=2)

    import httpx
    return OpenAI(
        api_key=os.getenv("OPENAI_API_KEY"),
        timeout=60,
        max_retries=2,
        http_client=httpx.Client(timeout=60, trust_env=False),
    )


client = build_openai_client()

# In-memory stores (keyed by session_id)
context_store: dict[str, str] = {}          # factual knowledge files
char_docs_store: dict[str, str] = {}        # character style/profile docs (per char)
conversation_store: dict[str, list] = {}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def extract_text_from_file(file) -> str:
    filename = file.filename.lower()
    content = file.read()

    if filename.endswith(".pdf"):
        try:
            from pypdf import PdfReader
            reader = PdfReader(BytesIO(content))
            return "\n".join(page.extract_text() or "" for page in reader.pages)
        except Exception as e:
            return f"[Error reading PDF: {e}]"

    elif filename.endswith(".docx"):
        try:
            from docx import Document
            doc = Document(BytesIO(content))
            return "\n".join(p.text for p in doc.paragraphs if p.text)
        except Exception as e:
            return f"[Error reading DOCX: {e}]"

    else:
        return content.decode("utf-8", errors="ignore")


def build_system_prompt(character_name: str, character_tone: str,
                        session_id: str, char_id: str = "1") -> str:
    char_docs = char_docs_store.get(f"{session_id}_chardocs_{char_id}", "")
    context   = context_store.get(session_id, "")

    parts = [f"You are {character_name}."]

    if character_tone:
        parts.append(character_tone)

    # Character profile documents — teach the model HOW to speak as this person
    if char_docs:
        parts.append(
            f"The following documents (news articles, interviews, writings, or quotes) are authentic "
            f"source material about or by {character_name}. "
            f"Study their exact vocabulary, sentence rhythm, rhetorical style, recurring themes, "
            f"emotional patterns, and idiosyncrasies. Reproduce their authentic voice precisely — "
            f"not a generic impression, but the specific way THEY speak and think:\n\n"
            f"{char_docs[:12000]}"
        )

    parts.append(
        "Respond naturally as if speaking aloud in a live conversation. "
        "Keep replies concise and conversational — no more than a few sentences unless the topic demands depth. "
        "Never use markdown, bullet points, or headers. Speak in plain natural sentences."
    )

    # Knowledge context — factual material the bot can draw on to answer questions
    if context:
        parts.append(
            f"You also have access to the following reference knowledge to answer questions accurately:\n\n"
            f"{context[:12000]}"
        )

    return "\n\n".join(parts)


def get_or_create_history(session_key: str) -> list:
    if session_key not in conversation_store:
        conversation_store[session_key] = []
    return conversation_store[session_key]


def append_to_store(store: dict, key: str, new_text: str) -> None:
    existing = store.get(key, "")
    store[key] = (existing + "\n\n" + new_text).strip() if existing else new_text


def synthesize_speech(input_text: str, tts_voice: str, tts_quality: str) -> tuple[bytes, str]:
    if tts_voice == "custom":
        cartesia_api_key = os.getenv("CARTESIA_API_KEY", "")
        cartesia_voice_id = os.getenv("CARTESIA_VOICE_ID", "")
        cartesia_version = os.getenv("CARTESIA_VERSION", "2025-04-16")
        cartesia_model_id = os.getenv("CARTESIA_MODEL_ID", "sonic-2")

        if not cartesia_api_key:
            raise ValueError("CARTESIA_API_KEY is missing for custom voice synthesis.")
        if not cartesia_voice_id:
            raise ValueError("CARTESIA_VOICE_ID is missing for custom voice synthesis.")

        payload = {
            "model_id": cartesia_model_id,
            "transcript": input_text,
            "voice": {"mode": "id", "id": cartesia_voice_id},
            "output_format": {
                "container": "wav",
                "encoding": "pcm_f32le",
                "sample_rate": 44100
            }
        }

        req = urllib.request.Request(
            url="https://api.cartesia.ai/tts/bytes",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {cartesia_api_key}",
                "Cartesia-Version": cartesia_version,
                "Content-Type": "application/json",
            },
            method="POST",
        )

        try:
            use_system_proxy = env_flag("CARTESIA_USE_SYSTEM_PROXY", "0")
            if use_system_proxy:
                resp = urllib.request.urlopen(req, timeout=60)
            else:
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                resp = opener.open(req, timeout=60)

            with resp:
                return resp.read(), "audio/wav"
        except urllib.error.HTTPError as e:
            details = e.read().decode("utf-8", errors="ignore")
            raise ValueError(f"Cartesia TTS HTTP {e.code}: {details}") from e
        except urllib.error.URLError as e:
            raise ValueError(f"Cartesia TTS network error: {e.reason}") from e

    tts_resp = client.audio.speech.create(model=tts_quality, voice=tts_voice, input=input_text)
    return tts_resp.content, "audio/mpeg"


def format_server_error(prefix: str, err: Exception) -> str:
    details = str(err).strip() or err.__class__.__name__
    return f"{prefix}: {details}"


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route("/health")
def health():
    return jsonify({"status": "ok"}), 200


@app.route("/")
def index():
    return render_template("index.html")


# ── Knowledge Context ────────────────────────────────────────────────────────

@app.route("/api/upload-context", methods=["POST"])
def upload_context():
    session_id = request.form.get("session_id", "default")
    files = request.files.getlist("files")

    file_names = []
    for f in files:
        if not f.filename:
            continue
        text = extract_text_from_file(f)
        if text.strip():
            append_to_store(context_store, session_id, f"=== {f.filename} ===\n{text}")
            file_names.append(f.filename)

    return jsonify({"success": True, "files": file_names})


@app.route("/api/remove-context", methods=["POST"])
def remove_context():
    data = request.json or {}
    context_store.pop(data.get("session_id", "default"), None)
    return jsonify({"success": True})


# ── Character Profile Documents ──────────────────────────────────────────────

@app.route("/api/upload-char-docs", methods=["POST"])
def upload_char_docs():
    session_id = request.form.get("session_id", "default")
    char_id    = request.form.get("char_id", "1")          # "1" or "2"
    files      = request.files.getlist("files")

    store_key  = f"{session_id}_chardocs_{char_id}"
    file_names = []

    for f in files:
        if not f.filename:
            continue
        text = extract_text_from_file(f)
        if text.strip():
            append_to_store(char_docs_store, store_key, f"=== {f.filename} ===\n{text}")
            file_names.append(f.filename)

    return jsonify({"success": True, "files": file_names})


@app.route("/api/remove-char-docs", methods=["POST"])
def remove_char_docs():
    data      = request.json or {}
    session_id = data.get("session_id", "default")
    char_id   = data.get("char_id", "1")
    char_docs_store.pop(f"{session_id}_chardocs_{char_id}", None)
    return jsonify({"success": True})


# ── Voice Chat (Human ↔ Bot) ─────────────────────────────────────────────────

@app.route("/api/voice-chat", methods=["POST"])
def voice_chat():
    session_id     = request.form.get("session_id", "default")
    character_name = request.form.get("character_name", "Assistant")
    character_tone = request.form.get("character_tone", "")
    char_id        = request.form.get("char_id", "1")
    tts_voice      = request.form.get("tts_voice", "alloy")
    tts_quality    = request.form.get("tts_quality", "tts-1")
    audio_file     = request.files.get("audio")

    if not audio_file:
        return jsonify({"error": "No audio file provided"}), 400

    with tempfile.NamedTemporaryFile(suffix=".webm", delete=False) as tmp:
        audio_file.save(tmp.name)
        tmp_path = tmp.name

    try:
        with open(tmp_path, "rb") as f:
            transcript = client.audio.transcriptions.create(
                model="whisper-1", file=f, response_format="text"
            )
        user_text = transcript if isinstance(transcript, str) else transcript.text
    except Exception as e:
        return jsonify({"error": format_server_error("Transcription failed", e)}), 502
    finally:
        os.unlink(tmp_path)

    if not user_text or not user_text.strip():
        return jsonify({"error": "Could not transcribe audio — please speak clearly."}), 400

    session_key = f"{session_id}_main"
    history = get_or_create_history(session_key)
    history.append({"role": "user", "content": user_text})

    system_prompt = build_system_prompt(character_name, character_tone, session_id, char_id)
    messages = [{"role": "system", "content": system_prompt}] + history[-20:]

    try:
        completion = client.chat.completions.create(model="gpt-4o", messages=messages)
        assistant_text = completion.choices[0].message.content
    except Exception as e:
        return jsonify({"error": format_server_error("Chat generation failed", e)}), 502

    history.append({"role": "assistant", "content": assistant_text})

    try:
        audio_bytes, audio_mime = synthesize_speech(assistant_text, tts_voice, tts_quality)
    except ValueError as e:
        return jsonify({"error": str(e)}), 500
    audio_b64 = base64.b64encode(audio_bytes).decode("utf-8")

    return jsonify({
        "transcript":    user_text,
        "response_text": assistant_text,
        "audio_b64":     audio_b64,
        "audio_mime":    audio_mime,
    })


# ── Bot-to-Bot Turn ──────────────────────────────────────────────────────────

@app.route("/api/bot-turn", methods=["POST"])
def bot_turn():
    data           = request.json or {}
    session_id     = data.get("session_id", "default")
    bot_id         = data.get("bot_id", "b1")
    char_id        = data.get("char_id", "1")
    character_name = data.get("character_name", "Bot")
    character_tone = data.get("character_tone", "")
    tts_voice      = data.get("tts_voice", "alloy")
    tts_quality    = data.get("tts_quality", "tts-1")
    incoming       = data.get("message", "")
    is_starter     = data.get("is_starter", False)

    session_key   = f"{session_id}_{bot_id}"
    system_prompt = build_system_prompt(character_name, character_tone, session_id, char_id)

    if is_starter:
        conversation_store[session_key] = []
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user",   "content": "Please introduce yourself briefly and open the conversation naturally."},
        ]
    else:
        history = get_or_create_history(session_key)
        history.append({"role": "user", "content": incoming})
        messages = [{"role": "system", "content": system_prompt}] + history[-20:]

    try:
        completion = client.chat.completions.create(model="gpt-4o", messages=messages)
        assistant_text = completion.choices[0].message.content
    except Exception as e:
        return jsonify({"error": format_server_error("Chat generation failed", e)}), 502

    get_or_create_history(session_key).append({"role": "assistant", "content": assistant_text})

    try:
        audio_bytes, audio_mime = synthesize_speech(assistant_text, tts_voice, tts_quality)
    except ValueError as e:
        return jsonify({"error": str(e)}), 500
    audio_b64 = base64.b64encode(audio_bytes).decode("utf-8")

    return jsonify({
        "text":           assistant_text,
        "audio_b64":      audio_b64,
        "audio_mime":     audio_mime,
        "character_name": character_name,
    })


# ── Clear Session ────────────────────────────────────────────────────────────

@app.route("/api/clear", methods=["POST"])
def clear():
    data       = request.json or {}
    session_id = data.get("session_id", "default")
    for store in (conversation_store, context_store, char_docs_store):
        for k in [k for k in store if k.startswith(session_id)]:
            store.pop(k, None)
    return jsonify({"success": True})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    debug = os.environ.get("FLASK_DEBUG", "").lower() in ("1", "true", "yes")
    app.run(host="0.0.0.0", port=port, debug=debug)

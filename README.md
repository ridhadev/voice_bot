# VoiceBot Studio

A voice-enabled chatbot web app powered entirely by OpenAI APIs.

## Features

- **Voice input** → OpenAI Whisper transcribes your speech
- **AI responses** → GPT-4o generates in-character replies
- **Voice output** → OpenAI TTS speaks the response aloud
- **Custom cloned voice** → select `Custom` voice to route TTS through Cartesia
- **Character Studio** — define any persona with a name, personality description, and voice
- **Knowledge Context** — upload `.txt`, `.pdf`, `.md`, or `.docx` files; the bot answers questions using that knowledge
- **Bot-to-Bot Mode** — configure two characters and watch them hold a full spoken conversation autonomously

## Setup

### 1. Prerequisites
- Python 3.10+ (tested with 3.12)
- An [OpenAI API key](https://platform.openai.com/api-keys)

### 2. Install dependencies

```bash
python3 -m venv venv
source venv/bin/activate        # Windows: venv\Scripts\activate
pip install -r requirements.txt
```

### 3. Configure your API key

```bash
cp .env.example .env
# then open .env and paste your key
```

`.env`:
```
OPENAI_API_KEY=sk-...your-key-here...
CARTESIA_API_KEY=sk_car_...your-cartesia-key...
CARTESIA_VOICE_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
# Optional:
# CARTESIA_MODEL_ID=sonic-2
# CARTESIA_VERSION=2025-04-16
# OPENAI_USE_SYSTEM_PROXY=0
# CARTESIA_USE_SYSTEM_PROXY=0
```

### 4. Run

```bash
source venv/bin/activate
python app.py
```

Open [http://localhost:5000](http://localhost:5000) in your browser.

## Usage

### Human Mode (default)
1. Fill in **Character 1** — name, personality, and voice
2. Optionally drag & drop files into **Knowledge Context**
3. Click the **microphone button**, speak, click again to stop
4. The bot transcribes, thinks, and speaks back

### Bot Mode
1. Configure both **Character 1** and **Character 2**
2. Switch to **Bot Mode** via the header toggle
3. Adjust the turn delay slider
4. Click **Start Conversation** — the two bots will talk to each other indefinitely
5. Click **Stop** to end the conversation

## Project Structure

```
cahtbot/
├── app.py              # Flask backend (STT + Chat + TTS endpoints)
├── requirements.txt
├── .env                # Your API key (git-ignored)
├── templates/
│   └── index.html      # Main UI
└── static/
    ├── style.css       # Dark-theme styles
    └── app.js          # Frontend logic
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/voice-chat` | Transcribe audio → GPT-4o → TTS |
| `POST` | `/api/bot-turn` | Single turn for bot-to-bot mode |
| `POST` | `/api/upload-context` | Upload context files |
| `POST` | `/api/remove-context` | Clear context for a session |
| `POST` | `/api/clear` | Clear full session |

"""Real clients, synthetic credentials, only the test's loopback listeners."""
import os
import sys

def loopback(event, args):
    if event == "socket.connect" and (not isinstance(args[1], tuple) or args[1][0] != "127.0.0.1"):
        raise RuntimeError("nonlocal connect")
    if event == "socket.getaddrinfo" and args[0] not in ("127.0.0.1", b"127.0.0.1"):
        raise RuntimeError("nonlocal lookup")

sys.addaudithook(loopback)
os.environ["HOME"] = sys.argv[1]
os.environ["MODAL_SERVER_URL"] = "http://127.0.0.1:" + sys.argv[2]
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["DO_NOT_TRACK"] = "1"

stage = "OpenAI"
try:
    from openai import OpenAI
    client = OpenAI(max_retries=0)
    # Both requests must share this command's placeholder.
    for _ in range(2):
        assert client.models.list().data == []

    stage = "Modal"
    import modal
    modal.Client.from_env().hello()

    stage = "Anthropic"
    from anthropic import Anthropic
    assert Anthropic(max_retries=0).models.list().data == []

    stage = "Gemini"
    from google import genai
    with genai.Client() as gemini:
        assert list(gemini.models.list()) == []

    stage = "OpenRouter"
    router = OpenAI(api_key=os.environ["OPENROUTER_API_KEY"], base_url=os.environ["OPENROUTER_BASE_URL"], max_retries=0)
    router.chat.completions.create(model="test", messages=[{"role": "user", "content": "fixture"}])

    stage = "Hugging Face"
    from huggingface_hub import HfApi
    assert HfApi().whoami()["name"] == "test"

    stage = "Mistral"
    from mistralai.client import Mistral
    assert Mistral(api_key=os.environ["MISTRAL_API_KEY"],
                   server_url=os.environ["MISTRAL_SERVER_URL"]).models.list().data == []
except Exception as exc:
    print(stage, type(exc).__name__)
    sys.exit(1)

print("SDK checks passed")

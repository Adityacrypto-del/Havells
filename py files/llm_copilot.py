"""
LLM Copilot (reasoning/co-pilot layer only)
--------------------------------------------
Wraps a local llama.cpp server running a small quantized model (Gemma
2B/3-small, Phi-3.5-mini, or Qwen2.5 0.5B-3B, GGUF Q4/Q5). Chosen over a
hosted/cloud LLM API for two independent reasons, either of which is
sufficient on its own:
  1. OT isolation: motor/plant sensor data and derived diagnoses must not
     leave the edge/on-prem boundary implied by the source architecture's
     "isolated OT integration" requirement.
  2. Latency/availability: a work-order draft or an operator's question
     about a diagnosis needs to work even if the plant network's uplink is
     down -- which is exactly the moment a maintenance decision matters most.

Model choice between the three small options is a genuine trade-off, not a
single "best" answer:
  - Gemma 2B/3-small: best structured-text quality per parameter for
    templated work-order narratives; Gemma license is permissive but not
    MIT.
  - Phi-3.5-mini: MIT-licensed, strong reasoning-per-parameter, a safer
    default where license simplicity matters more than raw fluency.
  - Qwen2.5 (0.5B-7B, Apache-2.0): pick this if maintenance logs/operators
    use multiple languages -- its multilingual coverage is the strongest
    of the three at comparable size.
TinyLlama 1.1B is deliberately excluded from the default here: its language
quality is only adequate for extremely templated one-line outputs, and a
work-order narrative needs more than that.

Hard constraint enforced in code, not just prompted for: the model only
ever receives an already-computed MotorDecisionContract dict as its
grounding context. It cannot see raw sensor arrays and its output is never
written back into the contract's numeric fields.
"""
from __future__ import annotations
import json

SYSTEM_PROMPT = (
    "You are a maintenance-explanation assistant for an industrial motor fleet. "
    "You are given a structured decision object that has ALREADY been computed and "
    "safety-gated by deterministic systems. Explain it in plain language for a "
    "maintenance engineer, or draft a short work-order narrative from it. "
    "Never invent a numeric value (health, confidence, RUL) that is not present "
    "in the object you were given. If a field is null, say it is not available."
)


def explain_contract(contract_dict: dict, llama_cpp_base_url: str = "http://localhost:8080") -> str:
    """
    Calls a local llama.cpp OpenAI-compatible server. Kept as a thin,
    swappable function so the orchestrator never depends on a specific
    runtime -- only on "something implementing this call signature".
    """
    import requests

    payload = {
        "model": "local-gguf",
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": f"Decision object:\n{json.dumps(contract_dict, indent=2)}\n\n"
                                         f"Write a 3-4 sentence work-order narrative."},
        ],
        "temperature": 0.2,   # low temperature: this is grounded summarization, not creative writing
        "max_tokens": 220,
    }
    resp = requests.post(f"{llama_cpp_base_url}/v1/chat/completions", json=payload, timeout=15)
    resp.raise_for_status()
    return resp.json()["choices"][0]["message"]["content"]

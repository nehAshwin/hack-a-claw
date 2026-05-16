from __future__ import annotations

import importlib
import logging
import os
from pathlib import Path
from typing import Any, Protocol

log = logging.getLogger(__name__)


class RuntimeAdapter(Protocol):
    """Adapter contract for external NemoClaw/OpenShell runtimes."""

    async def startup(self, policy: dict[str, Any]) -> None:
        ...

    async def shutdown(self) -> None:
        ...

    async def start_incident(self, incident_id: str, policy: dict[str, Any]) -> None:
        ...

    async def end_incident(self, incident_id: str) -> None:
        ...

    async def feed_audio_text(
        self,
        incident_id: str,
        text: str,
        speaker: str | None = None,
    ) -> None:
        ...

    @property
    def active_incidents(self) -> list[str]:
        ...

    @property
    def runtime_name(self) -> str:
        ...

    def runtime_evidence(self) -> dict[str, Any]:
        ...


def use_external_runtime() -> bool:
    return os.getenv("USE_NEMOCLAW_RUNTIME", "false").lower() == "true"


def load_runtime_adapter_from_env(bus: Any, policy_path: str | Path) -> RuntimeAdapter | None:
    """
    Load a custom runtime adapter class from env:
      NEMOCLAW_RUNTIME_ADAPTER="some.module:ClassName"
    """
    if not use_external_runtime():
        return None

    spec = os.getenv("NEMOCLAW_RUNTIME_ADAPTER", "").strip()
    if not spec:
        log.warning(
            "USE_NEMOCLAW_RUNTIME=true but NEMOCLAW_RUNTIME_ADAPTER is unset; "
            "continuing in local asyncio mode"
        )
        return None

    if ":" not in spec:
        raise RuntimeError(
            "Invalid NEMOCLAW_RUNTIME_ADAPTER format. "
            "Expected 'module.path:ClassName'."
        )

    module_name, class_name = spec.split(":", 1)
    module = importlib.import_module(module_name)
    cls = getattr(module, class_name, None)
    if cls is None:
        raise RuntimeError(f"Adapter class '{class_name}' not found in module '{module_name}'")

    adapter = cls(bus=bus, policy_path=str(policy_path))
    log.info("Loaded external NemoClaw runtime adapter: %s", spec)
    return adapter

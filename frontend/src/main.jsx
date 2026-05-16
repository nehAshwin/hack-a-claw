import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

try {
  createRoot(document.getElementById("root")).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
} catch (err) {
  const root = document.getElementById("root");
  root.innerHTML = `<div style="padding:16px;color:#fff;background:#160a0a;font-family:monospace">
    Failed to boot frontend: ${String(err)}
  </div>`;
}

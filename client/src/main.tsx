import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

// Always dark mode
document.documentElement.classList.add("dark");

// Font variables
document.documentElement.style.setProperty("--font-sans", "'Inter', system-ui, sans-serif");
document.documentElement.style.setProperty("--font-mono", "'JetBrains Mono', 'Fira Code', monospace");

if (!window.location.hash) {
  window.location.hash = "#/";
}

createRoot(document.getElementById("root")!).render(<App />);

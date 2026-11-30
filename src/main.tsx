import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./themes/win98.css";
import "./themes/scope.css";
import "./themes/ledger.css";
import "./themes/proof.css";
import "./themes/glass.css";
import { applyTheme, readGlassTint, readTheme } from "./theme";

if ("__DESKTOP_ACRYLIC__" in window) {
  document.documentElement.dataset.backdrop = "acrylic";
}
document.documentElement.dataset.glassTint = readGlassTint();
applyTheme(readTheme());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

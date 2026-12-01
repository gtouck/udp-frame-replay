import { useState } from "react";
import ReceiverView from "./components/ReceiverView";
import ChromeBar from "./components/ChromeBar";
import Workspace from "./layout/Workspace";
import StatusBar from "./components/StatusBar";
import { useEnginePolling } from "./useEnginePolling";
import { usePreflight } from "./usePreflight";
import { useSessionPersist } from "./useSessionPersist";

export default function App() {
  const [receiving, setReceiving] = useState(false);
  useEnginePolling();
  usePreflight();
  useSessionPersist();

  return (
    <div className="app workspace-app" data-receive-page={receiving}>
      <ChromeBar receiving={receiving} onNavigate={setReceiving} />
      <Workspace />
      <StatusBar />
      <ReceiverView visible={receiving} />
    </div>
  );
}

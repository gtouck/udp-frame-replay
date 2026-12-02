import { useState } from "react";
import ReceiverView from "./components/ReceiverView";
import ChromeBar, {type ToolPage} from "./components/ChromeBar";
import ProbeView from "./components/ProbeView";
import DebugView from "./components/DebugView";
import Workspace from "./layout/Workspace";
import StatusBar from "./components/StatusBar";
import { useEnginePolling } from "./useEnginePolling";
import { usePreflight } from "./usePreflight";
import { useSessionPersist } from "./useSessionPersist";

export default function App() {
  const [page, setPage] = useState<ToolPage>("send");
  useEnginePolling(page === "send");
  usePreflight();
  useSessionPersist();

  return (
    <div className="app workspace-app" data-tool={page}>
      <ChromeBar page={page} onNavigate={setPage} />
      <Workspace />
      <StatusBar />
      <ReceiverView visible={page === "receive"} />
      <ProbeView visible={page === "probe"} />
      <DebugView visible={page === "debug"} />
    </div>
  );
}

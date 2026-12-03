import { useCallback, useState } from "react";
import { PortLookup, type PortFilter } from "./components/PortConflict";
import ReceiverView from "./components/ReceiverView";
import ChromeBar, {type ToolPage} from "./components/ChromeBar";
import ProbeView from "./components/ProbeView";
import DebugView from "./components/DebugView";
import SerialDebugView from "./components/SerialDebugView";
import Workspace from "./layout/Workspace";
import StatusBar from "./components/StatusBar";
import { useEnginePolling } from "./useEnginePolling";
import { usePreflight } from "./usePreflight";
import { useSessionPersist } from "./useSessionPersist";

export default function App() {
  const [page, setPage] = useState<ToolPage>("send");
  const [portFilter, setPortFilter] = useState<PortFilter>();
  const [serialActivity, setSerialActivity] = useState<string | null>(null);
  const inspectPort = useCallback((filter: PortFilter) => { setPortFilter(filter); setPage("probe"); }, []);
  useEnginePolling(page === "send");
  usePreflight();
  useSessionPersist();

  return (
    <PortLookup.Provider value={inspectPort}><div className="app workspace-app" data-tool={page}>
      <ChromeBar page={page} onNavigate={setPage} serialActivity={serialActivity} />
      <Workspace />
      <StatusBar />
      <ReceiverView visible={page === "receive"} />
      <ProbeView visible={page === "probe"} portFilter={portFilter} />
      <DebugView visible={page === "debug"} />
      <SerialDebugView visible={page === "serial"} onActivityChange={setSerialActivity} />
    </div></PortLookup.Provider>
  );
}

import ChromeBar from "./components/ChromeBar";
import Workspace from "./layout/Workspace";
import StatusBar from "./components/StatusBar";
import { useEnginePolling } from "./useEnginePolling";
import { usePreflight } from "./usePreflight";
import { useSessionPersist } from "./useSessionPersist";

export default function App() {
  useEnginePolling();
  usePreflight();
  useSessionPersist();

  return (
    <div className="app workspace-app">
      <ChromeBar />
      <Workspace />
      <StatusBar />
    </div>
  );
}

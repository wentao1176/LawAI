import { createRoot } from 'react-dom/client';
import { ApplicationClient } from '../client/application-client';
import { App } from './workspace';
import './styles.css';
import type {} from '../client/desktop-bridge';

const root = createRoot(document.getElementById('root')!);
root.render(<main className="startup"><strong>LegalDrama Studio</strong><p>正在连接本地制作服务</p></main>);
async function boot() {
  if (!window.studio) {
    root.render(<main className="startup"><strong>LegalDrama Studio</strong><p>请从 Windows 应用打开此工作台。</p></main>);
    return;
  }
  const connection = await window.studio.connection();
  root.render(<App client={new ApplicationClient(connection)} desktop={window.studio} />);
}
void boot().catch(() => root.render(<main className="startup" role="alert">本地制作服务无法连接，请重新打开软件。</main>));

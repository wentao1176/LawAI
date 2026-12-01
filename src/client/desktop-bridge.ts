import type { Connection } from './application-client';

export interface DesktopBridge {
  connection(): Promise<Connection>;
  security(): { isolated: boolean; sandboxed: boolean };
  saveKey(key: string): Promise<{ secretRef: string; lastFour: string }>;
  discardKey(secretRef: string): Promise<void>;
  chooseDirectory(): Promise<string | null>;
  revealProject(projectId: string): Promise<void>;
  openArtifact(artifactId: string): Promise<void>;
}
declare global { interface Window { studio?: DesktopBridge } }

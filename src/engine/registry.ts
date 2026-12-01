import type { ZodType } from 'zod';
import type { NodeRun, Run, Template } from '../contracts/entities';
import type { Capability, WorkflowNode } from '../contracts/schemas';
import { StudioError } from '../domain/rules';
import type { AdapterDescriptor, ModelRequest } from '../providers/protocol';
import type { GatewayContext, CallValue } from '../providers/gateway';

export interface NodeContext {
  run: Run; node: WorkflowNode; task: NodeRun; signal: AbortSignal; template?: Template; adapter?: AdapterDescriptor;
  videoAdapter?: AdapterDescriptor;
  call(request: ModelRequest, slot: string, options?: Pick<GatewayContext, 'kind' | 'parents'>): Promise<CallValue>;
  info(message: string): void;
}
export interface NodeOutput { output?: unknown; artifactIds?: string[]; review?: { scriptId?: string }; skipped?: string }
export interface Executor {
  id: string; label: string; description: string; capability?: Capability; tools: string[];
  timeoutMs: number; input: ZodType; output: ZodType;
  execute(input: unknown, context: NodeContext): Promise<NodeOutput>;
}
export class AgentRegistry {
  private readonly registry = new Map<string, Executor>();
  add<Input>(definition: Omit<Executor, 'input' | 'execute'> & {
    input: ZodType<Input>; execute(input: Input, context: NodeContext): Promise<NodeOutput>
  }) {
    if (this.registry.has(definition.id)) throw new StudioError('agent_exists', '执行器已经注册');
    this.registry.set(definition.id, {
      ...definition,
      execute: (input, context) => definition.execute(definition.input.parse(input), context)
    });
  }
  get(id: string) {
    const result = this.registry.get(id);
    if (!result) throw new StudioError('agent_missing', '未注册执行器：' + id, 422);
    return result;
  }
  list() { return [...this.registry.values()]; }
}

import { useRef, useState, type FormEvent } from 'react';
import { ApiError, type ApplicationClient, type PublicProfile } from '../client/application-client';
import type { DesktopBridge } from '../client/desktop-bridge';
import type { Project } from '../contracts/entities';
import { profileSchema, type Capability, type ProfileInput } from '../contracts/schemas';
import type { AdapterDescriptor } from '../providers/protocol';
import { Header, Modal, type Perform } from './shared';

const capabilities = ['text', 'image', 'video'] as const;
const titles: Record<Capability, string> = { text: '文本', image: '图像', video: '视频' };
const jsonModes = { plain: '普通 JSON', json_object: 'JSON Object', json_schema: 'JSON Schema' };
type Editor = { profile?: PublicProfile; values: Partial<ProfileInput> & Pick<ProfileInput, 'capability' | 'adapterId' | 'limits' | 'parameters'> };
type ConnectionResult = { state: string; message?: string; modelListed?: boolean; models?: string[] };
type ModelTest = { profile: PublicProfile; result: ConnectionResult };

function blankProfile(adapter: AdapterDescriptor, profiles: PublicProfile[]): Editor['values'] {
  return {
    name: adapter.title, capability: adapter.capability, adapterId: adapter.id,
    baseUrl: adapter.exampleUrl ?? '', modelId: adapter.exampleModel ?? '', region: adapter.exampleRegion ?? '',
    enabled: true, isDefault: !profiles.some(item => item.capability === adapter.capability && item.enabled && item.isDefault),
    limits: { timeoutMs: 90000, retries: 2, concurrency: adapter.capability === 'video' ? 1 : 2 },
    parameters: { jsonMode: adapter.thinking ? 'json_object' : undefined, videoInput: adapter.videoInputs ? adapter.videoInput : undefined }
  };
}
function editable(profile: PublicProfile): ProfileInput {
  const { id, revision, schemaVersion, createdAt, updatedAt, hasKey, testEvidence, ...input } = profile;
  void [id, revision, schemaVersion, createdAt, updatedAt, hasKey, testEvidence];
  return input;
}
function originOf(url: string) {
  try { return new URL(url).origin; } catch { return url; }
}

export function ModelsPage({ client, desktop, profiles, adapters, perform, refresh, project, showRun }: {
  client: ApplicationClient; desktop: DesktopBridge; profiles: PublicProfile[]; adapters: AdapterDescriptor[];
  perform: Perform; refresh(): Promise<void>; project?: Project; showRun(id: string): void;
}) {
  const [filter, setFilter] = useState<Capability | 'all'>('all');
  const [editor, setEditor] = useState<Editor>();
  const [test, setTest] = useState<ModelTest>();
  const real = adapters.filter(adapter => adapter.origin === 'real_provider');
  const chosen = real.find(adapter => adapter.id === editor?.values.adapterId);
  const byAdapter = new Map(real.map(item => [item.id, item]));
  const groups = filter === 'all' ? capabilities : [filter];
  function create(capability: Capability, preferred?: string) {
    const adapter = real.find(item => item.id === preferred) ?? real.find(item => item.capability === capability);
    if (adapter) setEditor({ values: blankProfile(adapter, profiles) });
  }
  function select(adapter: AdapterDescriptor) {
    setEditor(current => current && {
      profile: current.profile,
      values: { ...blankProfile(adapter, profiles), name: current.profile ? current.values.name : adapter.title,
        enabled: current.values.enabled, isDefault: current.profile?.capability === adapter.capability
          ? current.values.isDefault : blankProfile(adapter, profiles).isDefault }
    });
  }
  function openProbe(profile: PublicProfile) {
    void perform(async () => {
      const result = await client.post<ConnectionResult>(`/model-profiles/${profile.id}/test`);
      setTest({ profile, result }); await refresh();
    });
  }
  return <section className="page model-page">
    <Header title="模型中心">
      <button className="primary" disabled={!real.length} onClick={() => create(filter === 'all' ? 'text' : filter)}>新增模型</button>
    </Header>
    <div className="catalog-tools">
      <div className="tabs catalog-tabs" aria-label="按用途筛选模型">
        {(['all', ...capabilities] as const).map(item => <button key={item} aria-pressed={filter === item} className={filter === item ? 'selected' : ''}
          onClick={() => setFilter(item)}>{item === 'all' ? '全部' : titles[item]}</button>)}
      </div>
      <span className="subtle">{profiles.length} 项配置</span>
    </div>
    <div className="catalog">
      {groups.map(capability => {
        const group = profiles.filter(item => item.capability === capability);
        const presets = real.filter(item => item.capability === capability);
        return <section className="catalog-section" key={capability} aria-labelledby={'catalog-' + capability}>
          <div className="catalog-heading"><h2 id={'catalog-' + capability}>{titles[capability]}模型</h2>
            <button className="quiet" disabled={!presets.length} onClick={() => create(capability)}>添加{titles[capability]}模型</button></div>
          {group.length ? <div className="catalog-table"><table>
            <thead><tr><th>配置</th><th>服务地址</th><th>凭据与状态</th><th>操作</th></tr></thead>
            <tbody>{group.map(profile => {
              const adapter = byAdapter.get(profile.adapterId);
              const evidence = profile.testEvidence?.profileRevision === profile.revision ? profile.testEvidence : undefined;
              return <tr key={profile.id}>
                <th scope="row"><span className="model-identity"><strong>{profile.name}</strong>
                  {profile.isDefault && <small className="model-default">默认</small>}</span>
                  <span className="model-caption">{profile.modelId}</span></th>
                <td><span>{adapter?.service ?? adapter?.title ?? profile.adapterId}</span>
                  <span className="model-caption endpoint-label" title={profile.baseUrl}>{profile.baseUrl}</span></td>
                <td><span className={'connection-indicator' + (evidence?.state === 'reachable' ? ' verified' : '')}>
                  {!profile.enabled ? '已禁用' : !profile.hasKey ? '缺少 Key' : evidence?.state === 'reachable' ? '连接已检验' : '待验证'}
                </span>{profile.hasKey && <span className="model-caption">{profile.lastFour ? '尾号 ' + profile.lastFour : '系统已保存凭据'}</span>}</td>
                <td><div className="actions model-actions">
                  <button className="quiet" onClick={() => setEditor({ profile, values: editable(profile) })}>编辑</button>
                  <button className="quiet" onClick={() => openProbe(profile)}>测试连接</button>
                  <details className="model-menu"><summary aria-label={profile.name + '的更多操作'}>···</summary><div className="model-menu-body">
                    {!profile.isDefault && <button onClick={() => void perform(async () => {
                      await client.patch(`/model-profiles/${profile.id}`, { isDefault: true, enabled: true }); await refresh();
                    })}>设为默认</button>}
                    <button onClick={() => void perform(async () => {
                      await client.patch(`/model-profiles/${profile.id}`, { enabled: !profile.enabled }); await refresh();
                    })}>{profile.enabled ? '禁用' : '启用'}</button>
                    <button className="danger" onClick={() => {
                      if (window.confirm('删除此模型配置和对应密钥？')) void perform(async () => {
                        await client.remove(`/model-profiles/${profile.id}`); await refresh();
                      });
                    }}>删除</button>
                  </div></details>
                </div></td>
              </tr>;
            })}</tbody>
          </table></div> : <div className="catalog-empty">
            <span>尚未配置</span><div className="actions">{presets.filter(adapter => adapter.exampleModel).map(adapter =>
              <button key={adapter.id} onClick={() => create(capability, adapter.id)}>{adapter.title}</button>)}</div>
          </div>}
        </section>;
      })}
    </div>
    {editor && <Modal title={editor.profile ? '编辑模型配置' : '新增模型配置'} close={() => setEditor(undefined)}>
      <ModelEditor editor={editor} setEditor={setEditor} chosen={chosen} adapters={real} selectAdapter={select}
        client={client} desktop={desktop} perform={perform} saved={async () => { await refresh(); setEditor(undefined); }} />
    </Modal>}
    {test && <Modal title="连接测试" close={() => setTest(undefined)}>
      <TestModel test={test} adapter={byAdapter.get(test.profile.adapterId)} project={project} client={client} perform={perform}
        started={id => { setTest(undefined); showRun(id); }} />
    </Modal>}
  </section>;
}

function ModelEditor({ editor, setEditor, adapters, chosen, selectAdapter, client, desktop, perform, saved }: {
  editor: Editor; setEditor(editor: Editor): void; adapters: AdapterDescriptor[]; chosen?: AdapterDescriptor;
  selectAdapter(adapter: AdapterDescriptor): void; client: ApplicationClient; desktop: DesktopBridge; perform: Perform; saved(): Promise<void>;
}) {
  const key = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const values = editor.values;
  const update = (changes: Partial<ProfileInput>) => setEditor({ ...editor, values: { ...values, ...changes } });
  const parameters = (changes: Partial<ProfileInput['parameters']>) => update({ parameters: { ...values.parameters, ...changes } });
  const original = editor.profile;
  const vendorChanged = original?.hasKey && original.adapterId !== values.adapterId;
  const options = chosen?.exampleModels ?? (chosen?.exampleModel ? [chosen.exampleModel] : []);
  const supportsVersion = !!chosen?.seedanceVersions && !/^(?:doubao|dreamina)-seedance-2-/.test(values.modelId ?? '');
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!key.current?.value && original?.hasKey && originOf(original.baseUrl) !== originOf(values.baseUrl ?? '') &&
      !window.confirm('服务地址已更改。确认在新地址使用当前 API Key？')) return;
    setSaving(true);
    void perform(async () => {
      const input = profileSchema.parse(values);
      const raw = key.current?.value ?? '';
      if (key.current) key.current.value = '';
      const secret = raw.trim() ? await desktop.saveKey(raw) : undefined;
      try {
        if (original) await client.patch(`/model-profiles/${original.id}`, { ...input, ...secret, pricing: input.pricing ?? null });
        else await client.post('/model-profiles', { ...input, ...secret });
      } catch (error) {
        if (secret && error instanceof ApiError && error.failure.status < 500) await desktop.discardKey(secret.secretRef).catch(() => {});
        throw error;
      }
      await saved();
    }, '已保存模型配置').finally(() => setSaving(false));
  }
  return <form className="form model-form" onSubmit={save}>
    <div className="grid columns-2">
      <label>模型适配器<select value={values.adapterId} onChange={e => {
        const adapter = adapters.find(item => item.id === e.target.value);
        if (adapter) selectAdapter(adapter);
      }}>
        {capabilities.map(capability => <optgroup key={capability} label={titles[capability]}>
          {adapters.filter(adapter => adapter.capability === capability).map(adapter => <option key={adapter.id} value={adapter.id}>{adapter.title}</option>)}
        </optgroup>)}
      </select></label>
      <label>配置名称<input required value={values.name ?? ''} onChange={e => update({ name: e.target.value })} /></label>
      <label className="span-all">Base URL<input required type="url" value={values.baseUrl ?? ''} onChange={e => update({ baseUrl: e.target.value })} /></label>
      <label>Model ID<input value={values.modelId ?? ''} required list={options.length ? 'model-id-examples' : undefined}
        placeholder={chosen?.seedanceVersions ? '模型 ID 或推理接入点 ID' : '输入模型 ID'} onChange={e => update({ modelId: e.target.value })} />
        {options.length > 0 && <datalist id="model-id-examples">{options.map(item => <option key={item} value={item} />)}</datalist>}</label>
      <label>地域或工作空间<input value={values.region ?? ''} placeholder="可选" onChange={e => update({ region: e.target.value })} /></label>
      {!!chosen?.videoInputs && <label>视频输入<select value={values.parameters.videoInput ?? chosen.videoInput} onChange={e =>
        parameters({ videoInput: e.target.value as 'first-frame' | 'text' })}>
        <option value="first-frame">首帧生视频</option><option value="text">文生视频</option>
      </select></label>}
      {supportsVersion && <label>接入点的模型版本<select value={values.parameters.seedanceVersion ?? ''} onChange={e =>
        parameters({ seedanceVersion: e.target.value as ProfileInput['parameters']['seedanceVersion'] || undefined })}>
        <option value="">通用参数（4–15 秒，最高 720P）</option>
        {chosen?.seedanceVersions?.map(item => <option value={item} key={item}>Seedance {item}</option>)}
      </select></label>}
      <label className="span-all">API Key<input type="password" required={!!vendorChanged} autoComplete="new-password" ref={key}
        placeholder={vendorChanged ? '填写新适配器使用的 API Key' : original?.hasKey ? '留空沿用已保存的 Key' : '可稍后填写'} /></label>
      <label className="check"><input type="checkbox" checked={values.isDefault ?? false} onChange={e => update({ isDefault: e.target.checked })} />设为默认模型</label>
      <label className="check"><input type="checkbox" checked={values.enabled ?? true} onChange={e => update({ enabled: e.target.checked })} />启用配置</label>
    </div>
    {chosen?.videoInputs && <p className="subtle model-footnote">Seedance 的画质和时长取值随模型版本变化，开始运行前会校验。</p>}
    <details className="model-advanced"><summary>调用参数与费用</summary>
      <div className="form grid columns-3">
        <label>超时（秒）<input type="number" min={1} max={600} value={values.limits.timeoutMs / 1000}
          onChange={e => update({ limits: { ...values.limits, timeoutMs: +e.target.value * 1000 } })} /></label>
        <label>重试上限<input type="number" min={0} max={5} value={values.limits.retries}
          onChange={e => update({ limits: { ...values.limits, retries: +e.target.value } })} /></label>
        <label>账户并发<input type="number" min={1} max={8} value={values.limits.concurrency}
          onChange={e => update({ limits: { ...values.limits, concurrency: +e.target.value } })} /></label>
        <label>账户分组<input value={values.accountGroup ?? ''} placeholder="自动分组" onChange={e => update({ accountGroup: e.target.value })} /></label>
        <label>估算单价<input inputMode="decimal" placeholder="未知" value={values.pricing?.amount ?? ''} onChange={e => update({
          pricing: e.target.value ? { currency: values.pricing?.currency ?? 'CNY', unit: values.pricing?.unit ?? 'request', amount: e.target.value } : undefined
        })} /></label>
        {values.pricing && <>
          <label>币种<input value={values.pricing.currency} maxLength={3} onChange={e => update({ pricing: { ...values.pricing!, currency: e.target.value.toUpperCase() } })} /></label>
          <label>计费单位<select value={values.pricing.unit} onChange={e => update({ pricing: { ...values.pricing!, unit: e.target.value as 'request' | 'image' | 'second' } })}>
            <option value="request">每次请求</option>{chosen?.capability === 'video' && <option value="second">每生成秒</option>}{chosen?.capability === 'image' && <option value="image">每张图像</option>}
          </select></label>
        </>}
        {chosen?.capability === 'text' && <label>结构化输出<select value={values.parameters.jsonMode ?? 'plain'} onChange={e =>
          parameters({ jsonMode: e.target.value as keyof typeof jsonModes })}>
          {(chosen.jsonModes ?? ['plain', 'json_object', 'json_schema']).map(item => <option value={item} key={item}>{jsonModes[item]}</option>)}
        </select></label>}
        {chosen?.thinking && <label className="check"><input type="checkbox" checked={!!values.parameters.thinking}
          onChange={e => parameters({ thinking: e.target.checked })} />启用深度思考</label>}
        {chosen?.id === 'dashscope-qwen-image' && <label className="check"><input type="checkbox" checked={values.parameters.asyncImage ?? true}
          onChange={e => parameters({ asyncImage: e.target.checked })} />异步图像任务</label>}
      </div>
    </details>
    <div className="model-form-actions actions"><button className="primary" disabled={saving}>保存模型</button>
      {original?.hasKey && <button className="quiet danger" type="button" onClick={() => {
        if (window.confirm('清除该配置保存的全部密钥？未完成任务可能无法查询。')) void perform(async () => {
          await client.remove(`/model-profiles/${original.id}/key`); await saved();
        }, '已清除密钥');
      }}>清除密钥</button>}</div>
  </form>;
}

function TestModel({ test, adapter, project, client, perform, started }: {
  test: ModelTest; adapter?: AdapterDescriptor; project?: Project; client: ApplicationClient; perform: Perform; started(id: string): void;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState(false);
  const [firstFrame, setFirstFrame] = useState('');
  const [images, setImages] = useState<{ id: string; fileName: string }[]>();
  const profile = test.profile;
  const needsFrame = (profile.parameters.videoInput ?? adapter?.videoInput) === 'first-frame';
  const { result } = test;
  return <div className="form">
    <dl className="kv"><dt>配置</dt><dd>{profile.name}</dd><dt>模型</dt><dd>{profile.modelId}</dd><dt>服务地址</dt><dd>{profile.baseUrl}</dd></dl>
    <p>{result.state === 'reachable' ? result.modelListed ? '连接正常，服务返回了所选模型。' : '连接正常，列表中没有所选模型。'
      : result.message ?? '此接口需要通过生成请求验证。'}</p>
    {project ? <>
      {needsFrame && <label>试生成首帧<select value={firstFrame} onFocus={() => {
        if (!images) void perform(async () => setImages((await client.artifacts(project.id))
          .filter(item => item.origin !== 'mock' && item.mimeType.startsWith('image/'))));
      }} onChange={e => setFirstFrame(e.target.value)}>
        <option value="">选择项目的非模拟图片</option>{images?.map(image => <option key={image.id} value={image.id}>{image.fileName}</option>)}
      </select></label>}
      <label className="check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />授权一次付费试生成</label>
      <button disabled={!confirmed || (needsFrame && !firstFrame)} onClick={() => void perform(async () => {
        const run = await client.request<{ id: string }>('POST', `/model-profiles/${profile.id}/sample`, {
          projectId: project.id, confirmed: true, firstFrameId: firstFrame || undefined
        }, { 'Idempotency-Key': requestId });
        started(run.id);
      }, '已启动试生成')}>付费试生成</button>
    </> : <p className="subtle">打开项目后可进行付费试生成，输出会保存在该项目中。</p>}
  </div>;
}

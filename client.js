window.__ModuleLoader__.load({
  id: '@local/dsh-cross-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const words = {
      lang: ['zh','en'], navLabel: ['跨设备同步','Cross-device sync'], subtitle: ['局域网 / Tailscale 双向直连 · 不同步密钥 · 排除本地模型','Direct two-way sync over LAN / Tailscale · No secrets · Local models excluded by default'],
      preview: ['预览差异','Preview'], syncAll: ['立即全部同步','Sync all now'], sync: ['同步','Sync'], syncNow: ['立即同步','Sync now'],
      device: ['本机同步端点','This device & pairing'], name: ['设备名称','Device name'], server: ['同步服务器','Sync server'], port: ['端口','Port'], running: ['运行中','Running'], stopped: ['已停用','Disabled'], offline: ['未运行','Offline'],
      save: ['保存','Save'], rotate: ['重置配对密钥','Rotate token'], rotateConfirm: ['重置后，其他设备需要重新配对。继续吗？','Other devices will need to pair again. Continue?'], copy: ['复制配对串','Copy pairing code'], copied: ['已复制','Copied'], copyFailed: ['无法访问剪贴板，请选中配对串手动复制。','Clipboard unavailable. Select and copy the pairing code manually.'], pairing: ['配对串','Pairing code'],
      peers: ['已连接电脑','Connected peers'], noPeers: ['尚未连接电脑','No peers connected'], import: ['一键添加','Import'], manual: ['手动填写 URL 和密钥','Enter URL & token manually'], token: ['配对密钥','Pairing token'], add: ['添加','Add'], test: ['测试','Test'], remove: ['删除','Remove'], removeConfirm: ['确认删除此设备？','Remove this device?'], enabled: ['启用','Enabled'], never: ['尚未同步','Never synced'], lastSync: ['上次同步','Last sync'],
      scopes: ['同步范围与过滤规则','Sync scopes & model filter'], sessions: ['会话历史','Sessions'], skills: ['全局技能','Global skills'], models: ['模型与路由配置','Models & routing'], fileUnit: ['个文件','files'], skippedLinks: ['已跳过本机软链接','Skipped local symlinks'],
      safeModels: ['仅同步模型结构与默认项，不同步 API 密钥或 OAuth 凭证。','Only model structure and defaults sync. API keys and OAuth credentials do not sync.'], excludeLocal: ['排除本地模型（Ollama / LM Studio 等）','Exclude local models (Ollama / LM Studio, etc.)'], magpie: ['同步 Magpie 网关模型（127.0.0.1:3425）','Include Magpie gateway models (127.0.0.1:3425)'], patterns: ['排除关键词（逗号分隔）','Exclude keywords (comma-separated)'], included: ['将同步的提供方','Providers to sync'], excluded: ['已排除的本地提供方','Excluded local providers'], auto: ['自动同步','Auto-sync'], interval: ['查漏间隔（分钟）','Recheck (minutes)'],
      mappings: ['跨端工作区路径映射','Workspace path mappings'], mappingHint: ['Mac 和 Windows 的项目路径不同。在两台设备上填同一个逻辑名（如“工作”），路径各填本机的，相关会话就会归入对应工作区。未映射的工作区按文件夹名自动匹配，或归入默认工作区。','Mac and Windows use different paths. Give the workspace the same logical name on both devices and enter each device’s local path. Unmapped workspaces match by folder name or fall back to the default workspace.'], quickAdd: ['从本机工作区快速添加','Quick add from local workspaces'], key: ['逻辑名','Logical name'], path: ['本机路径','Local path'], label: ['显示名称（选填）','Display name (optional)'], duplicateKey: ['逻辑名已存在','That logical name already exists'],
      history: ['最近同步记录','Recent sync history'], latest: ['最近同步结果','Latest sync result'], noHistory: ['暂无同步记录','No sync history yet'], dryRun: ['预览','Dry run'], pulled: ['拉取','Pulled'], pushed: ['推送','Pushed'], forked: ['分叉会话','Forked sessions'], skipped: ['跳过','Skipped'], succeeded: ['成功','Success'], failed: ['失败','Failed'],
      quick: ['快速同步','Quick sync'], quickHint: ['工作区映射、模型过滤与端口设置位于「设置 → 跨设备同步」。','Workspace mappings, model filters and port are in Settings → Cross-device sync.'], close: ['关闭','Close'], progress: ['同步中','Syncing'], loading: ['正在加载…','Loading…'], updated: ['操作成功','Saved successfully'], testOk: ['连接测试通过','Connection test passed'], previewOk: ['差异预览已完成','Preview complete'], syncOk: ['同步已完成','Sync complete'], requestError: ['请求失败','Request failed'], retry: ['重试','Retry'],
      exported: ['已导出插件包','Plugin package exported'],
      manage: ['管理会话','Manage sessions'], manageElsewhere: ['管理其他设备上的此会话','Manage this session on another device'],
      access: ['允许此设备管理本机会话','Allow this device to manage sessions here'],
      grant: ['该设备可查看本机的会话标题、工作区和状态，并在该设备逐条确认后归档、取消归档、移入回收站或恢复会话。本机不会再次询问。','This device can see session titles, workspaces and status here. After confirming each session there, it can archive, unarchive, move to Trash or restore it. This computer will not ask again.'],
      remoteOnly: ['仅操作目标设备，不更改本机副本。活动会话不可操作。','Only the target device changes. Local copies stay intact. Active sessions cannot be changed.'],
      softDelete: ['移入回收站会从目标设备的工作区移出会话，保留原日志，可恢复，不会永久删除。','Trash removes the session from the target workspace but keeps its original log for recovery. Nothing is permanently deleted.'],
      manageHelp: ['请确认两端插件已更新，并通过各自的 Tailscale IP（100.x）完成双向配对，再到目标设备的「跨设备同步 → 同步这台电脑」中，为当前设备开启会话管理权限。','Update the plugin on both devices and pair both ways using each side’s Tailscale IP (100.x). Then, on the target, open Cross-device sync → Sync this computer and allow this device to manage sessions.'],
      archive:['归档','Archive'], unarchive:['取消归档','Unarchive'], trash:['移入回收站','Move to Trash'], restore:['恢复','Restore'],
      inbox:['未归档','Unarchived'], archived:['已归档','Archived'], trashed:['回收站','Trash'], active:['活动中','Active'],
      target:['目标设备','Target device'], reload:['刷新列表','Refresh list'], invalidReply:['未能核实目标设备或会话数据。','Could not verify the target device or session data.'],
      uncertain:['未确认操作结果。请先刷新列表核对目标状态，切勿重复提交。','Outcome unconfirmed. Refresh the list and check the target before trying again.'],
      remoteScreen:['远程屏幕','Remote screen'], openScreen:['打开远程屏幕','Open remote screen'], originalEntry:['原版入口','Original entry'], allScreens:['所有屏幕','All screens'], online:['在线','Online'], unverified:['暂未验证','Not verified yet'], connFailed:['连接失败','Connection failed'],
      addDevice:['添加设备','Add device'], connectAnother:['连接另一台','Connect to another'], inviteThis:['让对方连接本机','Let the other connect here'], devicesTab:['设备','Devices'], selfScreen:['本机屏幕','This screen'], screenAddress:['本机屏幕地址','This computer’s screen address'], copyAddress:['复制地址','Copy address'],
    };
    const zh = {}, en = {};
    for (const [key, [cn, english]] of Object.entries(words)) { zh[key] = cn; en[key] = english; }
    const css = `
.dsh-cs-source{font:500 11px/16px system-ui,sans-serif;display:inline-flex;vertical-align:middle;align-items:center;justify-content:center;padding:0 4px;border-radius:5px;box-sizing:border-box;max-width:54px;white-space:nowrap;overflow:hidden;flex:none;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,currentColor 8%,transparent)}
.dsh-cs-source[data-side=peer]{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,currentColor 12%,transparent)}
.dsh-cs-source[data-side=unknown]{background:none}
.dsh-cs-source-details{display:grid;gap:3px;color:var(--dsw-alias-tooltip-label,var(--dsw-alias-label-primary));font-size:12px;line-height:1.45;white-space:normal;overflow-wrap:anywhere;padding-block:4px}
.dsh-cs-browser{container-type:inline-size;min-width:0}
.dsh-cs-dialog.dsh-cs-manager{pointer-events:auto;width:min(720px,calc(100vw - 24px));max-height:calc(100dvh - 24px);text-align:start;white-space:normal}
.dsh-cs-dialog.dsh-cs-viewer{pointer-events:auto;width:calc(100vw - 26px);max-width:none;height:calc(100dvh - 26px);max-height:none;overflow:hidden;white-space:normal;padding:0;box-shadow:0 20px 80px #0005}
.dsh-cs-viewer[open]{display:flex;flex-direction:column}.dsh-cs-viewer>header,.dsh-cs-viewer>footer{padding:10px 16px}.dsh-cs-viewer iframe{display:block;width:100%;flex:1;min-height:0;border:0;background:#10121b}.dsh-cs-viewer header h2{max-width:50vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-cs-manager .dsh-cs-results{max-height:46dvh;padding-inline:3px}.dsh-cs-manager .dsh-cs-item{padding-block:12px}.dsh-cs-manager .dsh-cs-input{max-width:100%}.dsh-cs-manager progress{width:100%;accent-color:var(--dsw-alias-brand-primary)}
.dsh-cs-manager .dsh-cs-filters{margin:4px 0}.dsh-cs-manager .dsh-cs-button{white-space:normal}.dsh-cs-menu{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;color:inherit;background:none;font:inherit;border:none;border-radius:8px;text-align:start;cursor:pointer}.dsh-cs-menu:hover,.dsh-cs-menu:focus-visible{background:var(--dsw-alias-bg-layer-2)}
.dsh-cs-browser details{border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}.dsh-cs-browser summary{width:fit-content;font-weight:500}
.dsh-cs-browser form{margin:12px 0 0;align-items:end}.dsh-cs-browser form label.dsh-cs-row{padding-block:7px}
.dsh-cs-browser form [role]{flex-basis:100%}.dsh-cs-browser .dsh-cs-results{max-height:42vh;overflow:auto;overscroll-behavior:contain}
.dsh-cs-filters{margin:12px 0;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.dsh-cs-filters .dsh-cs-input{height:36px;width:auto;border-radius:10px;padding:5px 11px;font-size:13px;max-width:100%}
.dsh-cs-filters input[type=search]{flex:1 1 190px;min-width:0}
.dsh-cs-options{display:flex;flex-wrap:wrap;gap:6px}.dsh-cs-options button{max-width:100%;overflow-wrap:anywhere}
.dsh-cs-options .dsh-cs-button{font-size:13px;font-weight:500}.dsh-cs-browser .dsh-cs-options .dsh-cs-button[aria-pressed=true]{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}
.dsh-cs-browser .dsh-cs-empty{padding:36px 0;text-align:center;color:var(--dsw-alias-label-secondary)}
.dsh-cs-browser .dsh-cs-explain{margin:6px 0 0;line-height:1.55}.dsh-cs-browser .dsh-cs-legend{margin:14px 0 0;line-height:1.55}
.dsh-cs-record{font:inherit;display:grid;align-items:center;gap:12px;text-align:start;width:100%;padding:14px 10px;background:transparent;color:inherit;border:none;border-bottom:1px solid var(--dsw-alias-border-l1);grid-template-columns:minmax(0,1fr) minmax(106px,.32fr) minmax(106px,.32fr) 88px}
button.dsh-cs-record{cursor:pointer}button.dsh-cs-record:hover{background:var(--dsw-alias-bg-layer-2);border-radius:10px}
button.dsh-cs-record:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;border-radius:10px}
.dsh-cs-record>span,.dsh-cs-record-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}.dsh-cs-record-title{font-weight:500}.dsh-cs-record>span:last-child{text-align:end}
.dsh-cs-record-heading{padding-top:22px;padding-bottom:9px}.dsh-cs-record-peer{color:var(--dsw-alias-brand-primary)}.dsh-cs-mobile-only{display:none}
@container (max-width:640px){.dsh-cs-record{grid-template-columns:minmax(0,1fr) minmax(0,1fr) 68px;gap:5px 8px;font-size:12px;padding-inline:3px}.dsh-cs-record>span:first-child{grid-column:1/-1}.dsh-cs-record-title{font-size:14px}.dsh-cs-mobile-only{display:inline}.dsh-cs-record-heading{display:none}}
.dsh-cs-page,.dsh-cs-dialog{color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.45;overflow-wrap:anywhere}
.dsh-cs-page{display:grid;gap:16px;max-width:960px;margin:auto;padding:8px 4px 24px;min-width:0}
.dsh-cs-page *,.dsh-cs-dialog *{box-sizing:border-box;min-width:0}
.dsh-cs-page h1,.dsh-cs-page h2,.dsh-cs-dialog h2,.dsh-cs-dialog h3,.dsh-cs-page p,.dsh-cs-dialog p{margin:0}
.dsh-cs-page h1{font-size:24px}.dsh-cs-page h2,.dsh-cs-dialog h2{font-size:17px}.dsh-cs-dialog h3{font-size:14px;margin:6px 0}
.dsh-cs-card{display:grid;gap:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:clamp(12px,3vw,20px)}
.dsh-cs-stack{display:grid;gap:8px}.dsh-cs-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.dsh-cs-spread{justify-content:space-between}.dsh-cs-grow{flex:1 1 12rem}
.dsh-cs-muted{color:var(--dsw-alias-label-secondary)}.dsh-cs-small{font-size:12px}.dsh-cs-badge{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:2px 8px;font-size:12px}.dsh-cs-item{padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-cs-button,.dsh-cs-input,.dsh-cs-footer{font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);padding:6px 10px}
.dsh-cs-button,.dsh-cs-footer,.dsh-cs-switch,.dsh-cs-dialog summary,.dsh-cs-page summary{cursor:pointer}.dsh-cs-button:hover:not(:disabled),.dsh-cs-footer:hover{background:var(--dsw-alias-bg-layer-2)}
.dsh-cs-button:disabled,.dsh-cs-switch:disabled{opacity:.55;cursor:not-allowed}.dsh-cs-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:650}
.dsh-cs-button:focus-visible,.dsh-cs-input:focus-visible,.dsh-cs-footer:focus-visible,.dsh-cs-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-cs-field{display:grid;gap:4px;flex:1 1 10rem}.dsh-cs-number{flex:0 1 9rem}.dsh-cs-input{width:100%}
.dsh-cs-switch{font:inherit;color:inherit;display:inline-flex;align-items:center;text-align:start;gap:8px;border:0;padding:5px 0;background:none}.dsh-cs-track{width:32px;height:18px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:2px;background:var(--dsw-alias-bg-layer-2);flex:none}.dsh-cs-track:before{content:'';display:block;width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .15s}.dsh-cs-switch[aria-checked=true] .dsh-cs-track{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}.dsh-cs-switch[aria-checked=true] .dsh-cs-track:before{transform:translateX(14px);background:var(--dsw-alias-bg-base)}
.dsh-cs-good{color:var(--dsw-alias-state-success-primary)}.dsh-cs-bad{color:var(--dsw-alias-state-error-primary)}.dsh-cs-warn{color:var(--dsw-alias-state-warn-primary)}.dsh-cs-dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%;background:currentColor}.dsh-cs-idle{color:var(--dsw-alias-state-idle-primary)}.dsh-cs-pulse{color:var(--dsw-alias-brand-primary);animation:dsh-cs-pulse 1.3s infinite alternate}@keyframes dsh-cs-pulse{to{opacity:.35}}
.dsh-cs-footer{display:flex;align-items:center;gap:7px;background:transparent;border-color:transparent;position:relative;padding:5px 7px}.dsh-cs-footer[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2)}.dsh-cs-footer-narrow .dsh-cs-dot{position:absolute;top:3px;right:3px}
.dsh-cs-dialog{width:min(520px,calc(100% - 24px));max-height:calc(100% - 24px);margin:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:16px;background:var(--dsw-alias-bg-layer-1);overflow:auto}.dsh-cs-dialog::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent)}
.dsh-cs-progress{height:6px;overflow:hidden;border-radius:99px;background:var(--dsw-alias-bg-layer-2)}.dsh-cs-bar{height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transition:width .35s ease}
@media(prefers-reduced-motion:reduce){.dsh-cs-bar,.dsh-cs-track:before{transition:none}.dsh-cs-pulse{animation:none}}

.dsh-cs-page{gap:0;padding:12px 12px 32px}.dsh-cs-page h1{font-weight:600}.dsh-cs-tabs{display:flex;flex-wrap:wrap;gap:6px;margin:14px 0 24px}.dsh-cs-tabs .dsh-cs-button{background:transparent;color:var(--dsw-alias-label-secondary)}.dsh-cs-tabs [aria-selected=true]{background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);color:var(--dsw-alias-label-primary);font-weight:500}.dsh-cs-tabs .dsh-cs-badge{margin-inline-start:6px}
.dsh-cs-card{gap:0;border:0;border-radius:0;background:none;padding:0}.dsh-cs-page>.dsh-cs-card+.dsh-cs-card{margin-top:32px}.dsh-cs-card h2,.dsh-cs-card h3{font-size:14px;font-weight:600}.dsh-cs-card>h2,.dsh-cs-sectionHeader{padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l1)}.dsh-cs-card>p,.dsh-cs-card>form,.dsh-cs-card>.dsh-cs-stack:not(.dsh-cs-item){margin:12px 0 0}.dsh-cs-card form{align-items:end}
.dsh-cs-item{padding:14px 0;border-top:0;border-bottom:1px solid var(--dsw-alias-border-l1)}.dsh-cs-line{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.dsh-cs-itemTitle{font-weight:500}.dsh-cs-glyph{display:inline-grid;position:relative;color:var(--dsw-alias-label-secondary)}.dsh-cs-glyph .dsh-cs-dot{position:absolute;right:-2px;bottom:1px;box-shadow:0 0 0 2px var(--dsw-alias-bg-base)}.dsh-cs-small{font-size:12.5px}.dsh-cs-badge{border:0;background:var(--dsw-alias-bg-layer-2)}
.dsh-cs-button{border:0;border-radius:999px;background:var(--dsw-alias-bg-layer-2);padding:6px 14px;font-weight:500}.dsh-cs-button:hover:not(:disabled){filter:brightness(.92)}.dsh-cs-primary,.dsh-cs-primary:hover:not(:disabled){background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);padding-inline:16px}.dsh-cs-iconButton,.dsh-cs-iconButton:hover:not(:disabled){display:inline-grid;place-items:center;min-width:32px;min-height:32px;padding:0;background:transparent}.dsh-cs-button[aria-pressed=true]{font-weight:600}.dsh-cs-codeBox .dsh-cs-row{justify-content:center}.dsh-cs-codeBox .dsh-cs-row .dsh-cs-button{font-size:12px;padding:3px 9px}.dsh-cs-codeBox .dsh-cs-button[aria-pressed=true]{box-shadow:inset 0 0 0 1px var(--dsw-alias-label-secondary)}
.dsh-cs-track{width:36px;height:21px;border:0;padding:3px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent)}.dsh-cs-track:before,.dsh-cs-switch[aria-checked=true] .dsh-cs-track:before{width:15px;height:15px;background:white;box-shadow:0 1px 3px #0003}.dsh-cs-switch[aria-checked=true] .dsh-cs-track:before{transform:translateX(15px)}.dsh-cs-empty{display:grid;justify-items:center;text-align:center;padding:38px 12px;gap:13px}.dsh-cs-empty>div{color:var(--dsw-alias-label-secondary)}
.dsh-cs-feedback,.dsh-cs-page>.dsh-cs-stack{margin-bottom:14px;padding:8px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.dsh-cs-feedback{display:flex;align-items:center;justify-content:space-between;gap:8px}.dsh-cs-progress{height:4px}
.dsh-cs-networkProgress{max-width:18rem;margin-top:6px}.dsh-cs-connected{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}.dsh-cs-empty>.dsh-cs-row{justify-content:center}
.dsh-cs-dialog{background:var(--dsw-alias-bg-base);border-radius:20px}.dsh-cs-dialog::backdrop{background:#10131d70;backdrop-filter:blur(4px)}.dsh-cs-modal{width:min(440px,calc(100vw - 32px));max-height:calc(100dvh - 32px);border-radius:22px;padding:0;overflow:hidden auto;box-shadow:0 18px 60px #0004}.dsh-cs-banner{height:168px;position:relative;display:grid;place-items:center;background:radial-gradient(ellipse at 24% 15%,#e4edff99,transparent 55%),linear-gradient(135deg,#b8d4ff,#c8c4ff 45%,#8ec5ff)}.dsh-cs-banner>svg{max-width:90%;filter:drop-shadow(0 8px 20px #23478b38)}.dsh-cs-banner>.dsh-cs-iconButton,.dsh-cs-banner>.dsh-cs-iconButton:hover:not(:disabled){position:absolute;right:12px;top:12px;color:#252b44;background:#ffffff80}
.dsh-cs-modalBody{text-align:center;display:grid;gap:14px;padding:24px 28px 28px}.dsh-cs-modalBody h2{font-size:18px;font-weight:600}.dsh-cs-modalBody p{line-height:1.6}.dsh-cs-modalBody summary{text-align:start;margin:6px 0}.dsh-cs-modalBody .dsh-cs-primary{width:100%;padding-block:10px}.dsh-cs-segment{display:flex;gap:3px;justify-self:center;align-items:center;padding:3px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent)}.dsh-cs-segment .dsh-cs-button{background:transparent}.dsh-cs-segment [aria-pressed=true]{background:var(--dsw-alias-bg-base);box-shadow:0 1px 4px #0002}.dsh-cs-codeBox{border:1px solid var(--dsw-alias-border-l1);border-radius:16px;min-height:144px;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;padding:10px 12px 40px}.dsh-cs-codeActions{position:absolute;right:8px;bottom:5px;display:flex}.dsh-cs-shortCode{font:700 clamp(22px,7.5vw,32px)/1.2 ui-monospace,monospace;letter-spacing:.16em}.dsh-cs-directCode{font-size:18px;font-weight:600;word-break:break-all}.dsh-cs-claimInput{text-align:center;font:600 24px ui-monospace,monospace;letter-spacing:.14em;padding:14px 8px}
.dsh-cs-banner{background:radial-gradient(ellipse at 24% 15%,color-mix(in srgb,var(--dsw-alias-bg-base) 72%,#879fff),transparent 55%),linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-bg-base) 42%,#83b3ff),color-mix(in srgb,var(--dsw-alias-bg-base) 42%,#a29aff) 45%,color-mix(in srgb,var(--dsw-alias-bg-base) 42%,#3b97ff))}
.dsh-cs-deviceGrid{display:grid;gap:12px}.dsh-cs-deviceCard{display:grid;gap:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-layer-1);padding:14px;min-width:0}.dsh-cs-deviceCard details{border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px}.dsh-cs-deviceCard summary{cursor:pointer;font-weight:500;width:fit-content}
a.dsh-cs-button{display:inline-flex;align-items:center;justify-content:center;text-decoration:none}.dsh-cs-screenAddr{font-family:ui-monospace,monospace;overflow-wrap:anywhere}.dsh-cs-choice{display:grid;gap:2px;text-align:start;width:100%;cursor:pointer}.dsh-cs-choice:has(input:checked){outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dsh-cs-inviteBar{position:fixed;z-index:100;bottom:20px;inset-inline-end:20px;max-width:min(400px,calc(100vw - 40px));padding:14px 16px;box-shadow:0 8px 28px #0002;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);pointer-events:auto}.dsh-cs-devices .dsh-cs-primary{width:auto}.dsh-cs-devices .dsh-cs-row{min-width:0}.dsh-cs-devices .dsh-cs-grow{min-width:0;overflow-wrap:anywhere}.dsh-cs-devices summary{cursor:pointer}.dsh-cs-deviceCard .dsh-cs-row{flex-wrap:wrap}.dsh-cs-deviceCard p{margin:0;overflow-wrap:anywhere}
`;
    return { inject: ['slots', 'locale', 'uiWorkspace', 'sessions'], apply(ctx) {
      ctx.effect(() => ctx.locale.register('crossSync', { zh, en }));
      const t = ctx.locale.bind('crossSync');
      const api = './api/plugins/dsh-cross-sync/';
      let snapshot = { state: null, waiting: false, notice: null, loadError: null };
      const listeners = new Set();
      const publish = patch => { snapshot = { ...snapshot, ...patch }; listeners.forEach(fn => fn()); };
      const subscribe = fn => {
        listeners.add(fn);
        if (listeners.size === 1) void refresh();
        return () => {
          listeners.delete(fn);
          if (listeners.size) return;
          clearTimeout(timer);
          readController?.abort();
          // A submitted write may still finish after settings close.
          snapshot = { state: null, waiting: snapshot.waiting, notice: null, loadError: null };
        };
      };
      const useSnapshot = () => React.useSyncExternalStore(subscribe, () => snapshot);
      function useLocale() {
        const [, redraw] = React.useReducer(n => n + 1, 0);
        React.useEffect(() => ctx.locale.subscribe(redraw), []);
      }
      let live = false, timer, readController, writeController, revision = 0;
      async function request(path, payload, signal) {
        const res = await fetch(api + path, { cache: 'no-store', mode:'same-origin', redirect:'error', signal, ...(payload ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) } : {}) });
        let data;
        try { data = await res.json(); }
        catch (error) {
          if (signal?.aborted) throw error;
          throw Object.assign(new Error(`HTTP ${res.status} · ` + tr('响应不是 JSON，请检查插件版本与访问路径。','Expected JSON. Check the plugin version and URL.')), {status:res.status});
        }
        if (!res.ok || !data?.ok) throw Object.assign(new Error(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`), { status:res.status, state: data?.state, blocked: data?.result?.blocked });
        return data;
      }
      async function refresh() {
        if (!live || !listeners.size) return;
        clearTimeout(timer);
        readController?.abort();
        const controller = readController = new AbortController();
        const started = revision;
        try {
          const state = await request('state', null, controller.signal);
          if (live && !controller.signal.aborted && started === revision) publish({ state, loadError: null });
        } catch (error) {
          if (live && !controller.signal.aborted && started === revision) publish({ loadError: error.message });
        } finally {
            if (live && listeners.size && readController === controller) timer = setTimeout(refresh, snapshot.waiting || snapshot.state?.syncing?.active || snapshot.state?.tailscale?.task?.active ? 1200 : snapshot.state?.invitations?.outgoing?.length ? 3500 : 8000);
        }
      }
      async function submit(path, payload, key = 'updated') {
        if (!live || snapshot.waiting) return false;
        const controller = writeController = new AbortController();
        publish({ waiting: true, notice: null });
        void refresh();
        try {
          const signal = path==='session-access' ? AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]) : controller.signal;
          const data = await request(path, payload, signal);
          if (!live) return false;
          const results = Array.isArray(data.results) ? data.results : [];
          const failure = [data.result, ...results].find(row => row?.ok === false);
          const exportedPath = path === 'export' ? data.path || data.result?.path : undefined;
          revision++;
          let notice = failure ? { key: 'failed', error: String(failure.error || '') } : { key, path: exportedPath };
          if (!failure && path==='peers' && payload.action==='test' && data.result?.scopes?.sessions) {
            const {display,sessionDevices}=data.result;
            if (!sessionDevices) notice = { message:tr('连接正常。对端暂不支持设备标记，请检查插件版本和私网配对。','Connected. Check the remote plugin version and private pairing for device labels.') };
            else if (display) {
              const hint = !display.namesMatch ? tr('对端使用了不同的简称。','The remote computer uses different nicknames.')
                : display.rendered ? tr('对端侧栏已加载本机标记。','The remote sidebar has loaded this device’s label.')
                : tr('尚未确认侧栏显示，请在对端刷新页面。','Sidebar display is unconfirmed. Refresh the remote page.');
              notice = { message:tr(`对端已认出 ${display.fromSource} 条由本机创建的对话（含历史匹配）。`,`The peer identified ${display.fromSource} chats from this computer, including historical matches.`)+hint };
            }
          } else if (path === 'repair-sessions') {
            const {repaired, attached, skippedActive, failed} = data.result;
            notice = { bad: failed > 0, message: tr(`已修复 ${repaired} 条，重新关联 ${attached} 条，跳过使用中的会话 ${skippedActive} 条，失败 ${failed} 条。`,
              `Repaired: ${repaired} · Reattached: ${attached} · Active sessions skipped: ${skippedActive} · Failed: ${failed}`) };
          } else if (!failure && path === 'sync' && payload.dryRun) {
            const total = field => results.reduce((sum, result) => sum + Object.values(result[field] || {}).reduce((a,b) => a + b, 0), 0);
            const pulls = total('pulled'), pushes = total('pushed'), plugins = results.reduce((sum,r) => sum + (r.pluginCandidates || 0), 0);
            notice = { message: tr(`预计拉取 ${pulls} 项，推送 ${pushes} 项，待检查插件 ${plugins} 个。未更改数据。`,
              `Preview: ${pulls} to pull, ${pushes} to push, ${plugins} plugins to check. No changes made.`) };
          } else if (path === 'tailscale' && payload.action === 'start' && !data.state?.tailscale?.connected) {
            notice = { message: tr('请在 Tailscale 中点击「连接」，再刷新状态。','Select Connect in Tailscale, then refresh the status.') };
          }
          publish({ ...(data.state ? { state: data.state } : {}), notice });
          return !failure;
        } catch (error) {
          if (live) {
            revision++;
            const notice = path === 'peers' && payload.action === 'test' && error.blocked === 'tailscale'
              ? { pausedPeer: payload.peerId, checkedAt: Date.now() } : { key: 'requestError', error: error.message };
            publish({ ...(error.state ? { state: error.state } : {}), notice });
          }
          return false;
        } finally {
          if (live) { publish({ waiting: false }); void refresh(); }
        }
      }
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.plugin = 'dsh-cross-sync';
        style.textContent = css;
        document.head.append(style);
        live = true;
        return () => { live = false; clearTimeout(timer); readController?.abort(); writeController?.abort(); style.remove(); };
      });
      const cfg = payload => submit('config', payload);
      const peerAction = (action, peerId, peer) => submit('peers', { action, peerId, peer }, action === 'test' ? 'testOk' : 'updated');
      const sync = (peerId, dryRun = false) => submit('sync', { peerId, dryRun }, dryRun ? 'previewOk' : 'syncOk');
      const row = (...children) => h('div', { className: 'dsh-cs-row' }, ...children);
      const spread = (...children) => h('div', { className: 'dsh-cs-row dsh-cs-spread' }, ...children);
      const muted = text => h('p', { className: 'dsh-cs-muted dsh-cs-small' }, text);
      const badge = (text, type = '') => h('span', { className: `dsh-cs-badge ${type}` }, text);
      const dot = type => h('span', { className: `dsh-cs-dot dsh-cs-${type}`, 'aria-hidden': true });
      const button = (key, onClick, disabled = false, primary = false) => h('button', { type: onClick ? 'button' : 'submit', onClick, disabled, className: `dsh-cs-button${primary ? ' dsh-cs-primary' : ''}` }, t(key));
      const card = (key, ...children) => h('section', { className: 'dsh-cs-card' }, h('h2', null, t(key)), ...children);
      const platform = value => value && badge(({ darwin:'macOS', win32:'Windows', linux:'Linux' })[value] || value);
      const date = value => {
        const time=+new Date(value);if(!value || !Number.isFinite(time))return t('never');
        const mins=Math.max(0,Math.floor((Date.now()-time)/60000));if(!mins)return tr('刚刚','Just now');
        const [n,unit]=mins<60?[mins,'minute']:mins<1440?[Math.floor(mins/60),'hour']:[Math.floor(mins/1440),'day'];
        return new Intl.RelativeTimeFormat(t('lang'),{numeric:'always'}).format(-n,unit);
      };
      const field = (key, value, setter, options = {}) => h('label', { className: `dsh-cs-field${options.type === 'number' ? ' dsh-cs-number' : ''}` },
        h('span', { className:'dsh-cs-muted dsh-cs-small' }, options.label || t(key)),
        h('input', { className:'dsh-cs-input', value: value ?? '', onChange: setter ? e => setter(e.target.value) : undefined, ...options, label: undefined }));
      const toggle = (title, checked, onChange, disabled) => h('button', { className:'dsh-cs-switch', type:'button', role:'switch', 'aria-label':title, 'aria-checked': Boolean(checked), disabled, onClick: () => onChange(!checked) }, h('span', { className:'dsh-cs-track', 'aria-hidden':true }));
      const form = (onSubmit, ...children) => h('form', { className:'dsh-cs-row', onSubmit: e => { e.preventDefault(); void onSubmit(); } }, ...children);
      function CrossSyncNavIcon({ size = 16, active } = {}) {
        return h('svg', { width:size, height:size, viewBox:'0 0 16 16', fill:'none', stroke:'currentColor', strokeWidth:active ? 1.65 : 1.45, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true }, h('path', { d:'M2.3 6A5.9 5.9 0 0 1 12.7 4l1 1.2m0-3v3.1h-3.1M13.7 10A5.9 5.9 0 0 1 3.3 12l-1-1.2m0 3v-3.1h3.1' }));
      }
      const syncDetail = text => /\d[\d.]*\s*\/\s*[\d.]+\s*MiB/.test(text) && !/已确认|confirmed/i.test(text) ? tr('已确认 ','Confirmed ')+text : text;
      function Progress({ state }) {
        if (!state?.syncing?.active) return null;
        const { progress, phase, detail } = state.syncing;
        if (phase==='repair') return h('div',{role:'status'},tr('正在备份并修复本机旧会话…','Backing up and repairing local sessions…'));
        const pct = Math.min(100, Math.max(0, Number(progress) || 0));
        return h('div', { className:'dsh-cs-stack' }, spread(h('strong', null, t('progress')), `${Math.round(pct)}%`),
          h('div', { className:'dsh-cs-progress', role:'progressbar', 'aria-label': t('progress'), 'aria-valuenow':pct }, h('div', { className:'dsh-cs-bar', style:{ width:`${pct}%` } })), muted([phase, syncDetail(detail)].filter(Boolean).join(' · ')));
      }
      function Feedback({ notice, loadError }) {
        if ((!notice || notice.pausedPeer) && !loadError) return null;
        const bad = Boolean(loadError || notice?.bad || notice?.error !== undefined);
        const message = loadError ? `${t('requestError')}: ${loadError}` : notice.message ?? (notice.path ? h('span',null,t(notice.key),tr('：',': '),nt(notice.path)) : [t(notice.key), notice.error].filter(Boolean).join(': '));
        return h('div', { role:bad ? 'alert' : 'status', className:`dsh-cs-feedback ${bad ? 'dsh-cs-bad' : 'dsh-cs-good'}` }, message, loadError ? button('retry',refresh) : ib(t('close'),'close',()=>publish({notice:null})));
      }
      const tr = (cn,en) => t('lang') === 'zh' ? cn : en;
      const os = state => ({darwin:'Mac',win32:'Windows',linux:'Linux'})[state?.device?.platform] || 'Mac';
      const nt = text => h('span',{translate:'no'},text);
      const glyphs = {laptop:'M4 5h16v12H4z M2 19h20',refresh:'M20 4v5h-5M4 20v-5h5M4 10a8 8 0 0 1 14-4l2 3M20 14a8 8 0 0 1-14 4l-2-3',clock:'M12 6v6l4 2M3 12a9 9 0 1 0 2-6M3 4v4h4',sun:'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10',shield:'M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3z',copy:'M8 8h12v13H8zM16 8V3H3v13h5',check:'m5 12 4 4L19 6',close:'m6 6 12 12M18 6 6 18'};
      const icon = (name,size=20) => h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:glyphs[name]}));
      const action = (label,click,disabled=false,primary=false) => h('button',{type:click?'button':'submit',onClick:click,disabled,className:`dsh-cs-button${primary?' dsh-cs-primary':''}`},label);
      const ib = (label,name,click,disabled) => h('button',{type:'button',onClick:click,disabled,'aria-label':label,title:label,className:'dsh-cs-button dsh-cs-iconButton'},icon(name,16));
      const reload = () => ib(tr('刷新','Refresh'),'refresh',refresh);
      const section = (title,actions,...children) => h('section',{className:'dsh-cs-card'},h('header',{className:'dsh-cs-row dsh-cs-spread dsh-cs-sectionHeader'},h('h2',null,title),actions),...children);
      const item = (title,desc,control,glyph,key) => h('div',{key,className:'dsh-cs-item dsh-cs-line'},glyph && h('span',{className:'dsh-cs-glyph'},glyph),h('div',{className:'dsh-cs-grow'},h('div',{className:'dsh-cs-itemTitle'},title),desc),control);
      const switchRow = (title,desc,checked,change,busy,glyph) => item(title,desc && muted(desc),toggle(title,checked,change,busy),glyph && icon(glyph));
      const validCode = state => { const a=state?.pairing?.activeCode; return a?.code && +new Date(a.expiresAt)>Date.now() ? a : null; };
      const validScreenUrl = url => typeof url === 'string' && /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ts\.net:7443\/$/.test(url);
      function ScreenViewer({url,name,close}) {
        const titleId=React.useId(), frame=React.useRef(null);
        const [phase,setPhase]=React.useState('waiting');
        React.useEffect(()=>{
          const origin=new URL(url).origin;
          const timeout=setTimeout(()=>setPhase('timeout'),75000);
          const receive=e=>{
            if(!frame.current || e.source!==frame.current.contentWindow || e.origin!==origin ||
              e.data?.type!=='dsh-screen-ready' || e.data?.version!==1) return;
            clearTimeout(timeout);setPhase('ready');
          };
          window.addEventListener('message',receive);
          return ()=>{clearTimeout(timeout);window.removeEventListener('message',receive);};
        },[url]);
        const message=phase==='ready'?tr('查看器已接入','Viewer loaded'):phase==='timeout'?
          tr('未收到确认。请检查被控端，或单独打开。','No confirmation. Check the host or open separately.'):
          tr('等待对方在电脑上确认…','Waiting for approval on the host…');
        return h(Dialog,{viewer:true,titleId,close},
          h('header',null,spread(row(h('h2',{id:titleId},nt(name)),h('span',{role:'status'},badge(message,phase==='ready'?'dsh-cs-good':''))),
            row(h('a',{href:url,rel:'noopener noreferrer',target:'_blank',className:'dsh-cs-button',onClick:()=>setTimeout(close,0)},tr('单独打开 ↗','Open separately ↗')),
              action(tr('断开查看','Disconnect'),close)))),
          h('iframe',{ref:frame,src:url+'dsh-view',title:name,referrerPolicy:'origin',sandbox:'allow-scripts allow-same-origin allow-downloads',allow:'fullscreen; camera \'none\'; microphone \'none\'; display-capture \'none\''}),
          h('footer',null,muted(tr('关闭此窗口断开查看。如需撤销本次授权，请在被控电脑上停止共享。','Close this window to disconnect. To revoke access, stop sharing on the host.'))));
      }
      function ScreenControl({label,name,payload,expectedId,disabled=false,showAddress=false,primary=true}) {
        const [entry,setEntry]=React.useState(null), [busy,setBusy]=React.useState(false), [error,setError]=React.useState(''), [copied,setCopied]=React.useState(false);
        const flight=React.useRef(null);
        const local=location.hostname==='127.0.0.1' && location.protocol==='http:';
        const active=!disabled && entry?.id===expectedId ? entry : null;
        React.useEffect(()=>{
          setEntry(null);
          return ()=>{flight.current?.abort();};
        },[expectedId,disabled]);
        React.useEffect(()=>{
          if(!entry || entry.inline)return;
          const timer=setTimeout(()=>setEntry(null),60000);
          return ()=>clearTimeout(timer);
        },[entry]);
        const openNow=async()=>{
          if (flight.current || disabled || !expectedId) return;
          const controller=flight.current=new AbortController();
          setBusy(true); setError(''); setEntry(null); setCopied(false);
          try {
            const r=await request('screen-entry',payload,AbortSignal.any([controller.signal,AbortSignal.timeout(16000)]));
            if (!live || controller.signal.aborted || r.deviceId!==expectedId || !validScreenUrl(r.url)) throw new Error('invalid entry');
            const desk=local && (showAddress ? r.deskUrl==='http://127.0.0.1:17443/' : /^http:\/\/127\.0\.0\.1:1744[4-7]\/$/.test(r.deskUrl)) ? r.deskUrl : null;
            const inline=!showAddress && r.inline===true && location.origin==='http://127.0.0.1:3080';
            setEntry({id:expectedId,url:r.url,desk,inline});
          } catch(e) {
            if(live && !controller.signal.aborted) setError(e.status && e.status<500 ? e.message : tr('暂时找不到屏幕地址，请检查两台设备上的 Tailscale。','Screen address unavailable. Check Tailscale on both computers.'));
          } finally {flight.current=null;if(live)setBusy(false);}
        };
        const link=(url,text)=>h('a',{href:url,target:'_blank',rel:'noopener noreferrer',className:'dsh-cs-button'},text);
        return h('div',{className:'dsh-cs-stack'},
          row(action(busy?tr('核对中…','Checking…'):label,openNow,disabled||busy,primary),
            active && !showAddress && !active.inline && link(active.desk||active.url,tr('单独打开 ↗','Open separately ↗')),
            active && showAddress && action(copied?t('copied'):t('copyAddress'),async()=>{try{await navigator.clipboard.writeText(active.url);setCopied(true);}catch{setError(tr('请选中下方地址复制。','Select the address below to copy it.'));}}),
            active?.desk && (showAddress?link(active.desk,t('allScreens')):link(active.url,t('originalEntry')))),
          active?.inline && h(ScreenViewer,{name:name||label,url:active.url,close:()=>setEntry(null)}),
          active && !active.inline && !showAddress && muted(tr('此入口不支持页内查看，或对方还未开启共享。','Inline viewing is unavailable, or the host is not sharing yet.')),
          active && showAddress && h('input',{className:'dsh-cs-input dsh-cs-screenAddr',readOnly:true,value:active.url,translate:'no',onFocus:e=>e.target.select(),'aria-label':t('screenAddress')}),
          error && h('p',{role:'alert',className:'dsh-cs-bad dsh-cs-small'},error));
      }
      function LocalScreen({state}) {
        const [info,setInfo]=React.useState(null),[pending,setPending]=React.useState(false),[err,setErr]=React.useState('');
        const flight=React.useRef(null);
        async function load(op) {
          if(flight.current && (!op || flight.current.write)) return;
          if(op==='start' && info?.platform==='win32' && !window.confirm(tr('Windows 不逐台询问。能访问本机 7443 的私网设备均可操作屏幕、键鼠、文件和剪贴板。你已限制访问并同意？','All tailnet devices allowed on 7443 can access screen, input, files and clipboard. Have you restricted access and want to continue?')))return;
          flight.current?.abort();
          const controller=flight.current=new AbortController();
          controller.write=Boolean(op);
          if(op){setPending(true);setErr('');}
          try {
            const data=await request('screen-setup',op ? {action:op,confirm:true}:null,AbortSignal.any([controller.signal,AbortSignal.timeout(op?60000:8000)]));
            if(!controller.signal.aborted){setInfo(data);setErr('');}
          } catch(e){
            if(!controller.signal.aborted) setErr(e.status?e.message:tr('无法确认当前状态，请刷新后再试。','Status unavailable. Refresh before retrying.'));
          } finally { if(flight.current===controller){flight.current=null;setPending(false);} }
        }
        React.useEffect(()=>{void load();return ()=>{flight.current?.abort();flight.current=null;};},[]);
        const local=info?.local && location.hostname==='127.0.0.1' && location.protocol==='http:';
        const host=info?.running, win=info?.platform==='win32', ready=host && info.phase==='ready';
        React.useEffect(()=>{
          if(!local || !host) return;
          const timer=setInterval(()=>void load(),ready?3500:1300);
          return ()=>clearInterval(timer);
        },[local,host,ready]);
        const guide=!local ? tr('请在这台电脑的本地 DSH 中开启或停止共享。','Use local DSH on this computer to start or stop sharing.') :
          info.occupied ? tr('已有屏幕服务在运行，可继续使用。要切换到内置共享，请在本机退出旧服务后刷新。','Another screen service is running. To use the built-in host, quit the other service here and refresh.') :
          !info.bundled ? (win ? tr('可直接查看其他设备。共享本机需在 Windows 上用插件源码构建。','You can view other computers. Build this plugin on Windows to share this one.') : tr('可查看其他设备。共享本机需要支持此平台的完整插件。','You can view other computers. Sharing requires the full bundle for this platform.')) :
          info.phase==='stopping'?tr('正在停止本机共享…','Stopping sharing…'):
          info.phase==='approval'?tr('请在本机弹窗确认是否接收连接请求。','Review the prompt on this computer.'):
          info.phase==='starting'?tr('正在连接 Tailscale 私网…','Connecting to Tailscale…'):
          info.phase==='error'?tr('共享未就绪。请检查系统权限、Tailscale 和端口占用。','Not ready. Check permissions, Tailscale and port availability.'):
          info.phase==='declined'?tr('已拒绝，本机未共享。','Declined. Not sharing.'):
          win?tr('Windows 不逐台询问。请先限制私网 7443 的访问范围。','Windows does not prompt per device. Restrict private port 7443 first.'):
          ready?tr('请在本机核对请求设备，停止共享会撤销本次授权。','Review the requesting device here. Stop sharing to revoke access.'):
          !state.tailscale?.connected?tr('先登录 Tailscale，再开启共享。','Sign in to Tailscale to share.'):
          tr('仅被控电脑需要开启。配对不会自动授予屏幕权限。','Only needed on the host. Pairing does not grant screen access.');
        const label=tr('这台电脑的屏幕','This computer’s screen');
        const tools=row(info?.hasSource && h('a',{href:api+'screen-source',download:'TailRemote-source.zip',className:'dsh-cs-button'},tr('下载源码 · AGPL-3.0','Source · AGPL-3.0')),
          state.tailscale?.connected && h(ScreenControl,{label:tr('获取屏幕链接','Get screen link'),payload:{self:true},expectedId:state.device?.id,disabled:!state.device?.id,showAddress:true,primary:false}));
        return h('div',{className:'dsh-cs-item'},h('div',{className:'dsh-cs-stack dsh-cs-grow'},
          spread(row(h('strong',null,label),ready && badge(tr('私网入口就绪','Private entry ready'),'dsh-cs-good')),
            local && (host ? action(tr('停止共享','Stop sharing'),()=>void load('stop'),pending||info.phase==='stopping'):
              info.occupied ? action(tr('刷新','Refresh'),()=>void load(),pending):
              info.canStart && action(tr('开启本机共享','Share this screen'),()=>void load('start'),pending||!state.tailscale?.connected))),
          info && h('div',{role:'status'},muted(guide)),
          local && host && info.permissions && row(
            info.permissions.screen ? badge(tr('已允许录屏','Recording allowed'),'dsh-cs-good') : action(tr('允许录屏','Allow screen recording'),()=>void load('screen'),pending),
            info.permissions.control ? badge(tr('已允许键鼠','Input allowed'),'dsh-cs-good') : action(tr('允许键鼠控制','Allow input control'),()=>void load('control'),pending)),
          err && row(h('span',{role:'alert',className:'dsh-cs-bad'},err),button('retry',()=>void load(),pending)),
          info && h('details',null,h('summary',null,tr('屏幕链接与源码','Screen link and source')),tools)));
      }
      const serverStatus = state => {
        const s=state.server || {}, ts=(s.addresses || []).find(a=>a.kind==='tailscale');
        if (s.error) return h('span',{className:'dsh-cs-bad'},s.error);
        if (!s.running) return t(s.enabled?'offline':'stopped');
        const network = ts && state.tailscale?.connected ? nt(`Tailscale · ${ts.address}`) : state.config?.tailscaleOnly ? tr('仅限 Tailscale · 等待连接','Tailscale only · Waiting for connection') : tr('局域网服务已启动','LAN service running');
        return h(React.Fragment,null,network,' · ',t('port'),' ',nt(s.port));
      };
      function Tailscale({state,busy}) {
        const ts=state.tailscale || {}, task=ts.task, connected=ts.state==='connected';
        const title=tr('加密内网（Tailscale）','Encrypted network (Tailscale)');
        const paused=state.peers?.some(p=>p.enabled && p.connectionIssue);
        const installLabel=tr('安装中…','Installing…'), connectedLabel=tr('已连接','Connected');
        const run=(label,operation)=>action(label,()=>submit('tailscale',{action:operation}),busy,true);
        let desc, control;
        if(task?.active) {
          const pct=Math.min(100,Math.max(0,Number(task.progress) || 0));
          desc=h(React.Fragment,null,muted(task.detail || installLabel),h('div',{className:'dsh-cs-progress dsh-cs-networkProgress',role:'progressbar','aria-label':title,'aria-valuenow':pct},h('div',{className:'dsh-cs-bar',style:{width:`${pct}%`}})));
          control=action(installLabel,()=>{},true);
        } else if(connected) {
          const count=ts.onlinePeers?.length || 0;
          desc=muted(ts.source==='interface' ? tr('如列表为空，可用配对码。','Use a pairing code if discovery is unavailable.') : tr(`${count} 台设备在线`,`${count} devices online`));
          control=badge(connectedLabel,'dsh-cs-good dsh-cs-connected');
        } else if(ts.state==='needs_login') {
          desc=muted(tr('已启动，请登录你的 Tailscale 账号（多台电脑登录同一账号即可互通）','Tailscale is running. Sign in with the same account on each computer to connect them.'));
          control=run(tr('一键登录','Sign in'),'login');
        } else if(ts.state==='needs_approval') {
          desc=muted(tr('等待 Tailscale 管理员批准这台设备。','Waiting for an administrator to approve this device.'));
          control=reload();
        } else if(ts.state==='connecting') {
          desc=muted(tr('正在等待 Tailscale 连接，请检查本机网络。','Waiting for Tailscale to connect. Check your network.'));
          control=reload();
        } else if(ts.state==='installed_not_running') {
          desc=muted(ts.source==='cli' ? tr('本机已停止连接。请打开 Tailscale，点击「连接」。','Disconnected on this computer. Open Tailscale and select Connect.') : tr('已安装，暂时无法确认连接。','Installed, but the connection could not be verified.'));
          control=run(state.device?.platform==='linux'?tr('连接 Tailscale','Connect Tailscale'):tr('打开 Tailscale','Open Tailscale'),'start');
        } else {
          desc=muted(tr('未安装 · 两台电脑连上同一 Tailscale 内网后即可跨网配对','Not installed · Join the same Tailscale network on both computers to pair across networks'));
          control=run(tr('一键安装','Install'),'install');
        }
        return item(title,h(React.Fragment,null,desc,paused && muted(state.config.autoSyncEnabled ? tr('恢复连接后将自动重试，无需重新配对。','Sync will retry automatically after reconnection. No need to pair again.') : tr('恢复连接后点「立即同步」，无需重新配对。','Select Sync now after reconnecting. No need to pair again.')),
          !task?.active && !connected && task?.error && h('p',{className:'dsh-cs-bad dsh-cs-small'},task.error)),control,h(React.Fragment,null,icon('shield'),dot(connected?'good':paused?'warn':'idle')));
      }
      const exportPackage = () => submit('export',{},'exported');
      const exportButton = (busy,title) => h('button',{type:'button',className:'dsh-cs-button',onClick:exportPackage,disabled:busy,title},tr('导出插件包','Export plugin package'));
      const cleanLabel = text => String(text || '').replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,' ').trim();
      function peerName(devices,p) {
        const label=cleanLabel(devices?.byId?.get(p.deviceId)?.label), name=cleanLabel(p.name || p.osLabel);
        return label && name && label!==name ? `${label} · ${name}` : label || name || p.deviceId || p.id;
      }
      function AuthorizedClient({client,busy,devices}) {
        const name=peerName(devices,client), allowed=client.canManage===true, eligible=client.managementEligible===true;
        const change=enabled=>{
          if ((enabled && !eligible) || !window.confirm(`${enabled?t('access'):tr('撤销会话管理权限','Revoke session management')}${tr('？','?')}\n${name}\nID: ${client.deviceId} · ${client.id}\n\n${enabled?t('grant')+' '+t('softDelete'):tr('同步配对不变。','Sync pairing is preserved.')}`)) return;
          void submit('session-access',{clientId:client.id,enabled});
        };
        return h('div',{className:'dsh-cs-item dsh-cs-stack'},
          spread(row(icon('laptop'),nt(name),platform(client.osLabel || client.platform)),action(tr('撤销访问权限','Revoke access'),()=>{
            if (!window.confirm(`${tr('撤销访问权限','Revoke access')}${tr('？','?')}\n${name}\nID: ${client.deviceId} · ${client.id}\n\n${tr('撤销后，该设备不能再连接本机，会话管理权限也会失效。','After revoking, this device can no longer connect here and its session-management permission stops immediately.')}`)) return;
            void submit('clients',{action:'revoke',clientId:client.id});
          },busy)),
          muted(nt(`ID: ${client.deviceId} · ${client.id}`)),
          muted(client.lastConnectedAt ? `${tr('上次连接时间','Last connected')} ${date(client.lastConnectedAt)}` : tr('从未连接','Never connected')),
          spread(t('access'),toggle(`${t('access')} · ${name}`,allowed,change,busy || (!eligible && !allowed))),
          muted(eligible ? t('grant') : tr('此连接不符合管理条件。请检查两端插件版本、允许连接、会话历史同步，并通过各自的 Tailscale IP（100.x）完成双向配对。','Not eligible. Check both plugin versions, Allow connections and session sync, and pair both ways using each side’s Tailscale IP (100.x).')));
      }
      function Device({state,busy}) {
        const devices=useDevices();
        const {waiting,notice}=useSnapshot();
        const [addSegment,setAddSegment]=React.useState(null);
        const c=state.config || {}, name=os(state);
        const invite=()=>{publish({notice:null});setAddSegment('invite');};
        return h(React.Fragment,null,
          addSegment && h(AddDevice,{state,waiting,notice,initialSegment:addSegment,close:()=>setAddSegment(null)}),
          section(tr(`可访问这台 ${name} 的设备`,`Devices with access to this ${name}`),row(reload(),action(tr('旧版配对码','Legacy code'),invite,busy)),
            switchRow(tr('允许连接','Allow connections'),serverStatus(state),c.serverEnabled,value => cfg({serverEnabled:value}),busy),
            h(Tailscale,{state,busy}),
            ...(state.authorizedClients?.length ? state.authorizedClients.map(client => h(AuthorizedClient,{key:client.id,client,busy,devices})) : [muted(tr('请在「设备」中选择「添加设备」。','Select Add device under Devices.'))])),
          section(tr('其他设置','Other settings'),null,
            switchRow(tr('仅允许 Tailscale 加密内网连接','Allow Tailscale encrypted network only'),tr('开启后拒绝普通局域网访问，只放行 Tailscale（100.64.x.x）加密流量','Reject ordinary LAN requests and accept Tailscale (100.64.x.x) encrypted traffic only'),c.tailscaleOnly,value => cfg({tailscaleOnly:value}),busy,'shield'),
            switchRow(tr('有变动时自动同步','Sync on change'),tr(`会话每轮结束、技能或模型设置变动后自动同步。连续改动合并发送，每 ${c.autoSyncIntervalMinutes} 分钟再查漏。`,`Sync after each turn or change to skills or model settings. Nearby edits are grouped. Recheck every ${c.autoSyncIntervalMinutes} minutes.`),c.autoSyncEnabled,value => cfg({autoSyncEnabled:value}),busy,'clock'),
            state.capabilities?.keepAwakeSupported && switchRow(tr(`让这台 ${name} 保持唤醒状态`,`Keep this ${name} awake`),tr('当电脑开启同步服务时，防止其进入睡眠状态','Prevent sleep while the sync service is running'),c.keepAwake,value => cfg({keepAwake:value}),busy,'sun')));
      }
      const describeError = error => String(error)
        .replace(/fetch failed$/,tr('无法连接设备，请检查网络和对端同步服务。','Connection failed. Check the network and the other device’s sync service.'))
        .replace(/The operation was aborted due to timeout$/,tr('连接超时，请检查两台设备的网络。','Connection timed out. Check the network on both devices.'));
      function pathLabel(connection) {
        if (connection?.type==='direct') return tr('Tailscale 直连','Tailscale direct');
        if (connection?.type==='peer-relay') return tr('私有中继','Peer relay');
        if (connection?.type!=='derp') return null;
        const code=connection.region;
        const city=({LAX:'洛杉矶',SFO:'旧金山',HKG:'香港',TOK:'东京',SIN:'新加坡',SEA:'西雅图'})[code];
        return tr(`公共中继 · ${city || code}`,`DERP relay · ${code}`);
      }
      function DeviceHome({compact=false}={}) {
        useLocale();
        const {state,waiting,notice,loadError}=useSnapshot();
        const devices=useDevices(), [target,setTarget]=React.useState(null), [addSegment,setAddSegment]=React.useState(null);
        const busy=waiting || Boolean(state?.syncing?.active);
        const peers=state?.peers || [], disabled=busy || !peers.some(p=>p.enabled && !p.connectionIssue);
        const openAdd=seg=>{publish({notice:null});setAddSegment(seg);};
        const title=compact ? tr('远程屏幕与会话','Remote screens & sessions') : tr('我的设备','My devices');
        const statusOf=p=>{
          if (!p.enabled) return {label:t('stopped'),tone:'idle'};
          if (p.connectionIssue) return {label:t('connFailed'),tone:'bad'};
          if (state?.tailscale?.source==='cli' && state.tailscale.onlinePeers?.some(r=>p.url?.startsWith(`http://${r.ip}:`))) return {label:t('online'),tone:'good'};
          if (p.lastSyncAt || p.lastStatus==='ok') return {label:tr('已配对','Paired'),tone:'idle'};
          return {label:t('unverified'),tone:'warn'};
        };
        const peerCard=p=>{
          const name=peerName(devices,p), st=statusOf(p), blocked=Boolean(p.connectionIssue), failed=p.lastStatus==='error';
          const last=[failed && p.lastAttemptAt && tr(`上次同步失败 · ${date(p.lastAttemptAt)}`,`Last sync failed · ${date(p.lastAttemptAt)}`),
            p.lastSyncAt && tr(`上次成功 ${date(p.lastSyncAt)}`,`Last success ${date(p.lastSyncAt)}`),
            p.pending>0 && tr(`${p.pending} 项待处理`,`${p.pending} pending`)].filter(Boolean).join(' · ');
          return h('article',{key:p.id,className:'dsh-cs-deviceCard'},
            row(h('span',{className:'dsh-cs-glyph'},icon('laptop'),dot(st.tone)),
              h('div',{className:'dsh-cs-grow'},h('div',{className:'dsh-cs-itemTitle'},nt(name)),
                h('div',{className:'dsh-cs-row'},platform(p.lastSeenOsLabel || p.lastSeenPlatform),p.lastSeenPluginVersion && badge(`v${p.lastSeenPluginVersion}`),p.syncing && badge(tr(`同步中 ${p.syncing.progress}%`,`Syncing ${p.syncing.progress}%`)),badge(st.label,st.tone==='good'?'dsh-cs-good':st.tone==='bad'?'dsh-cs-bad':st.tone==='warn'?'dsh-cs-warn':'')))),
            muted(last || t('never')),
            blocked && notice?.pausedPeer===p.id && h('p',{role:'status',className:'dsh-cs-small'},tr(`测试未发出：本机未连接 · ${date(notice.checkedAt)}`,`Test not sent: disconnected here · ${date(notice.checkedAt)}`)),
            row(h(ScreenControl,{key:`${p.deviceId}:${p.url}`,name,label:t('remoteScreen'),payload:{peerId:p.id,deviceId:p.deviceId},expectedId:p.deviceId,disabled:!p.enabled || !p.deviceId}),
              button('manage',()=>setTarget({peerId:p.id,deviceId:p.deviceId}),waiting || !p.enabled || blocked || !p.deviceId),
              !compact && button('syncNow',()=>sync(p.id),busy || !p.enabled || blocked)),
            !compact && h('details',null,h('summary',null,tr('更多与高级操作','More & advanced')),
              h('div',{className:'dsh-cs-stack'},
                !blocked && p.lastError && h('p',{className:'dsh-cs-bad dsh-cs-small'},describeError(p.lastError)),
                muted(h('span',null,nt(p.url),' ',p.connection && badge(pathLabel(p.connection)))),
                muted(nt(`ID: ${p.deviceId || p.id} · ${p.id}`)),
                p.syncing?.detail?.includes('MiB') && muted(syncDetail(p.syncing.detail)),
                row(button('test',()=>peerAction('test',p.id),busy),
                  button('preview',()=>sync(p.id,true),busy || !p.enabled || blocked),
                  action(p.enabled?tr('停用','Disable'):tr('启用','Enable'),()=>peerAction('update',p.id,{enabled:!p.enabled}),busy)),
                action(tr('移除设备','Remove device'),()=>{ if(window.confirm(`${t('removeConfirm')}\n${name}\nID: ${p.deviceId || p.id} · ${p.id}`)) void peerAction('remove',p.id); },busy))));
        };
        return h(React.Fragment,null,
          target && h(Manager,{initial:target,close:()=>setTarget(null),onAddDevice:()=>{setTarget(null);openAdd('connect');}}),
          addSegment && h(AddDevice,{state,waiting,notice,initialSegment:addSegment,close:()=>setAddSegment(null)}),
          section(title,row(!compact && reload(),!compact && peers.length>1 && action(tr('全部同步','Sync all'),()=>sync(),disabled),action(t('addDevice'),()=>openAdd('connect'),waiting || !state,true)),
            !state ? (loadError ? (compact ? h('div',{role:'alert',className:'dsh-cs-bad dsh-cs-stack'},muted(loadError),action(t('retry'),refresh)) : h('div',{role:'status'},muted(tr('正在重新加载设备列表…','Retrying device list…')))) : h('div',{role:'status'},t('loading'))) :
            h(React.Fragment,null,
              compact && h(Feedback,{notice,loadError}),
              (!compact || !state.tailscale?.connected) && h(Tailscale,{state,busy:waiting}),
              h(QuickInvites,{state}),
              peers.length ? h('div',{className:'dsh-cs-deviceGrid'},...peers.map(peerCard),muted(tr('管理会话需对方在「跨设备同步 → 设备权限」中单独允许。','Ask the other owner to enable session management in Cross-device sync → Device permissions.'))) :
                muted(tr('两台电脑登录同一 Tailscale 网络，点「添加设备」即可连接。','Sign both computers in to the same Tailscale network, then select Add device.')),
              h(LocalScreen,{state}))));
      }
      function RemoteConnectionDevices() {
        useLocale();
        return h(DeviceHome,{compact:true});
      }
      function LegacySessions({state,busy}) {
        const count=state.summary?.legacySessionCount;
        if (!count) return null;
        const repair=()=>{
          if (window.confirm(tr(`先备份原文件，再修复本机 ${count} 条旧会话的存储格式并重新关联工作区。使用中的会话会跳过，不会向其他设备发送数据。继续吗？`,
            `Back up and convert ${count} local legacy session logs, then reattach them to their workspaces? Active sessions will be skipped. Nothing will be sent to another device.`))) void submit('repair-sessions',{});
        };
        return section(tr('本机维护','Local maintenance'),null,item(tr(`${count} 条会话使用旧版格式`,`${count} sessions in an older format`),
          muted(tr('如果打不开，可先备份再修复。仅处理本机，跳过使用中的会话。','If they won’t open, back up and repair local logs. Active sessions are skipped.')),
          action(tr('修复旧会话','Repair sessions'),repair,busy),icon('clock')));
      }
      // The menu opens a picker only. Session IDs are matched locally against
      // the selected peer's response; never infer a write target from a badge.
      const pickerListeners=new Set();
      let pickerId=null;
      const watchPicker=fn=>{pickerListeners.add(fn);return ()=>pickerListeners.delete(fn);};
      const showPicker=id=>{pickerId=id;pickerListeners.forEach(fn=>fn());};
      function ManagerEntry({sessionId,useMenuOpenState}) {
        useLocale();
        const [,setOpen]=useMenuOpenState();
        return h('button',{type:'button',role:'menuitem',className:'dsh-cs-menu',onClick:()=>{
          setOpen(false); showPicker(sessionId);
        }},icon('laptop',16),t('manageElsewhere'));
      }
      function ManagerOverlay() {
        const id=React.useSyncExternalStore(watchPicker,()=>pickerId);
        return id ? h(Manager,{key:id,sessionId:id,close:()=>showPicker(null)}) : null;
      }
      const targetKey=p=>JSON.stringify([p.id,p.deviceId]);
      function Manager({initial,sessionId,close,onAddDevice}) {
        useLocale();
        const titleId=React.useId(), devices=useDevices(), {state,waiting,loadError}=useSnapshot();
        const [selection,select]=React.useState(initial ? targetKey({id:initial.peerId,deviceId:initial.deviceId}) : '');
        const writing=React.useRef(false), [saving,setSaving]=React.useState(false);
        const peers=state?.peers || [], current=peers.find(p=>targetKey(p)===selection);
        const usable=p=>p.enabled && !p.connectionIssue && p.deviceId && p.deviceId!==state?.device?.id;
        const dismiss=()=>{if(!writing.current) close();};
        const goAdd=()=>{if(!writing.current){close();onAddDevice?.();}};
        const lock=value=>{writing.current=value;setSaving(value);};
        const title=sessionId?t('manageElsewhere'):t('manage');
        const noUsable=Boolean(state && peers.length && !peers.some(usable));
        const reason=p=>!p.enabled ? tr('已停用，请在设备卡片的「更多与高级操作」中启用。','Disabled. Enable it under More & advanced on its device card.')
          : p.connectionIssue ? tr('连接失败或等待 Tailscale，请连接 Tailscale 后刷新。','Connection failed or waiting for Tailscale. Connect Tailscale, then refresh.')
          : !p.deviceId ? tr('缺少设备标识，请将其移除后通过 Tailscale IP 双向重新配对。','Missing device ID. Remove it and pair again both ways using Tailscale IPs.')
          : tr('暂不可用。','Unavailable.');
        return h(Dialog,{close:dismiss,titleId,manager:true},h('div',{className:'dsh-cs-stack dsh-cs-browser'},
          spread(h('h2',{id:titleId},title),ib(t('close'),'close',dismiss,saving)),
          sessionId && muted(nt(`ID: ${sessionId}`)),
          loadError && h('div',{role:'alert',className:'dsh-cs-bad'},loadError,' ',button('retry',refresh,saving)),
          !state ? !loadError && h('progress',{'aria-label':t('loading')}) : !peers.length ?
            h('div',{role:'status',className:'dsh-cs-stack'},muted(t('noPeers')),
              muted(tr('下一步：到「设置 → 跨设备同步 → 设备」点击「添加设备」，通过 Tailscale IP 完成双向配对，之后再回来管理会话。','Next: open Settings → Cross-device sync → Devices, select Add device, and finish two-way pairing over Tailscale IPs, then come back to manage sessions.')),
              onAddDevice && action(t('addDevice'),goAdd,saving,true)) :
            h('label',{className:'dsh-cs-stack'},t('target'),h('select',{className:'dsh-cs-input',disabled:saving,value:current?selection:'',onChange:e=>{if(!writing.current) select(e.target.value);}},
              h('option',{value:''},tr('请选择已配对的设备','Choose a paired device')),
              peers.map(p=>h('option',{key:p.id,value:targetKey(p),disabled:!usable(p)},`${peerName(devices,p)} · ${p.deviceId || p.id}`)))),
          muted(t('remoteOnly')),muted(t('softDelete')),
          noUsable && h('div',{role:'alert',className:'dsh-cs-stack'},h('p',null,t('invalidReply')),
            ...peers.map(p=>muted(`${peerName(devices,p)}：${reason(p)}`)),
            muted(t('manageHelp')),row(button('retry',refresh,saving),onAddDevice && action(t('addDevice'),goAdd,saving))),
          state && selection && (!current || !usable(current)) && !noUsable && h('div',{role:'alert',className:'dsh-cs-bad'},t('invalidReply'),' ',t('manageHelp'),' ',button('retry',refresh,saving)),
          current && (usable(current) || saving) && h(RemoteRows,{key:selection,peer:current,name:peerName(devices,current),sessionId,lock,busy:waiting || !!loadError || !!state.syncing?.active})));
      }
      const rowValid=r=>typeof r?.id==='string' && !!r.id && typeof r.title==='string' && typeof r.workspace==='string'
        && typeof r.revision==='string' && /^[a-f0-9]{64}$/i.test(r.revision)
        && ['archived','trashed','active','pinned'].every(k=>typeof r[k]==='boolean');
      const statusKey=r=>r.trashed?'trashed':r.archived?'archived':'inbox';
      const rowActions=r=>r.trashed?['restore']:[r.archived?'unarchive':'archive','trash'];
      function RemoteRows({peer,name,sessionId,lock,busy}) {
        const {id:peerId,deviceId}=peer;
        const [rows,setRows]=React.useState([]), [message,notify]=React.useState(null), [pending,setPending]=React.useState('list');
        const [filter,setFilter]=React.useState(''), [query,setQuery]=React.useState(''), [page,setPage]=React.useState(0);
        const flight=React.useRef(null), list=React.useRef(null), currentRows=React.useRef([]);
        const changeRows=next=>{currentRows.current=next;setRows(next);};
        const title=r=>cleanLabel(r.title) || r.id.slice(0,12);
        async function run(operation,r) {
          if (!live || flight.current) return;
          const write=operation!=='list';
          const payload={peerId,deviceId,action:operation};
          if (write) {
            const target=snapshot.state?.peers?.find(p=>p.id===peerId && p.deviceId===deviceId);
            if (busy || snapshot.waiting || snapshot.loadError || snapshot.state?.syncing?.active || !target?.enabled || target.connectionIssue ||
                !currentRows.current.includes(r) || r.active || !rowActions(r).includes(operation) || (sessionId && sessionId!==r.id)) return;
            const question=[`${t(operation)}${tr('？','?')}`,`${t('target')}: ${name} (${deviceId})`,`ID: ${r.id}`,title(r).slice(0,160),'',t('remoteOnly'),operation==='trash'?t('softDelete'):'',operation==='archive' && r.pinned ? tr('归档会取消置顶。','Archiving also unpins this session.'):''].join('\n');
            if (!window.confirm(question)) return;
            Object.assign(payload,{id:r.id,revision:r.revision,confirm:r.id});
            lock(true); publish({waiting:true});
          }
          const controller=new AbortController();
          flight.current=controller; setPending(operation); notify(null);
          if (!write) {changeRows([]);setPage(0);}
          try {
            const data=await request('manage-sessions',payload,AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]));
            if (!live || flight.current!==controller) return;
            if (data.ok!==true || data.deviceId!==deviceId) throw new Error(t('invalidReply'));
            if (write) {
              if (!rowValid(data.row) || data.row.id!==r.id || data.row.revision===r.revision || data.row.trashed!==(operation==='trash') ||
                (operation==='archive' && !data.row.archived) || (operation==='unarchive' && data.row.archived)) throw new Error(t('invalidReply'));
              changeRows(currentRows.current.map(x=>x===r?data.row:x));
              notify({text:`${t('succeeded')} · ${t(operation)} · ${name} · ${r.id}`});
            } else {
              if (!Array.isArray(data.rows) || !data.rows.every(rowValid) || new Set(data.rows.map(x=>x.id)).size!==data.rows.length) throw new Error(t('invalidReply'));
              changeRows(data.rows.filter(x=>!sessionId || x.id===sessionId).sort((a,b)=>b.lastEventTime-a.lastEventTime));
            }
          } catch (error) {
            if (!live || flight.current!==controller) return;
            changeRows([]);
            const reason=({403:tr('请检查管理权限、会话同步，并通过各自的 Tailscale IP（100.x）完成双向配对。','Check management permission and session sync, and pair both ways using each side’s Tailscale IP (100.x).'),
              409:tr('会话正在使用，或会话、配对、权限已变更。','The session is in use, or session, pairing or permissions changed.'),
              412:tr('目标设备的跨设备同步插件版本过旧。','The target sync plugin is out of date.')})[error.status] || describeError(error.message);
            notify({bad:true,text:`${t('requestError')} · ${name}: ${reason} ${write?t('uncertain'):t('manageHelp')}`});
          } finally {
            if (live && write) {publish({waiting:false});void refresh();}
            if (flight.current===controller) {
              flight.current=null;setPending('');
              if (write) lock(false);
            }
          }
        }
        React.useEffect(()=>{
          void run('list');
          return ()=>{const prior=flight.current;flight.current=null;currentRows.current=[];prior?.abort();if(prior) lock(false);};
        },[peerId,deviceId,sessionId]);
        const search=query.trim().toLowerCase();
        const matches=rows.filter(r=>(!filter || (filter==='active'?r.active:statusKey(r)===filter)) &&
          (!search || [r.id,title(r),r.workspace].some(text=>text.toLowerCase().includes(search))));
        const size=20, last=Math.max(0,Math.ceil(matches.length/size)-1), index=Math.min(page,last);
        React.useEffect(()=>{if(list.current) list.current.scrollTop=0;},[index,filter,query]);
        const searchHint=tr('搜索标题、工作区或 ID','Search title, workspace or ID');
        const render=r=>h('article',{key:r.id,className:'dsh-cs-item dsh-cs-stack'},
          row(h('strong',null,nt(title(r))),badge(t(statusKey(r))),r.pinned && badge(tr('置顶','Pinned')),r.active && badge(t('active'),'dsh-cs-warn')),
          muted(nt(`${r.workspace || tr('无工作区','No workspace')} · ${r.lastEventTime ? new Date(r.lastEventTime).toLocaleString(t('lang')) : '—'}`)),
          muted(nt(`ID: ${r.id}`)),r.active ? muted(tr('正在运行或已加载，请在目标设备结束使用后刷新。','Running or loaded. Finish using it on the target and refresh.')) :
            row(...rowActions(r).map(op=>button(op,()=>run(op,r),busy || !!pending))));
        return h('div',{className:'dsh-cs-stack'},
          spread(h('strong',null,nt(`${name} · ${deviceId}`)),button('reload',()=>run('list'),!!pending)),
          !sessionId && h('div',{className:'dsh-cs-filters'},
            h('input',{className:'dsh-cs-input',type:'search',placeholder:searchHint,'aria-label':searchHint,value:query,disabled:!!pending,onChange:e=>{setQuery(e.target.value);setPage(0);}}),
            h('select',{className:'dsh-cs-input','aria-label':tr('会话状态','Session status'),value:filter,disabled:!!pending,onChange:e=>{setFilter(e.target.value);setPage(0);}},
              h('option',{value:''},tr('全部状态','All states')),['inbox','archived','trashed','active'].map(k=>h('option',{key:k,value:k},t(k))))),
          pending && h('div',{role:'status'},pending==='list'?t('loading'):`${t(pending)}…`,h('progress',{'aria-label':t('manage')})),
          message && h('div',{role:message.bad?'alert':'status',className:message.bad?'dsh-cs-bad':'dsh-cs-good'},message.text),
          !pending && !message?.bad && !matches.length && muted(sessionId?tr('目标设备上没有相同 ID 的会话。','No session with this ID on the target.'):tr('没有匹配的会话','No matching sessions')),
          matches.length>0 && spread(muted(tr(`${matches.length} 条 · 第 ${index+1}/${last+1} 页`,`${matches.length} results · Page ${index+1}/${last+1}`)),last>0 && row(action(tr('上一页','Previous'),()=>setPage(index-1),!!pending || !index),action(tr('下一页','Next'),()=>setPage(index+1),!!pending || index===last))),
          h('div',{ref:list,className:'dsh-cs-results'},matches.slice(index*size,(index+1)*size).map(render)));
      }
      function Dialog({close,titleId,modal,manager,viewer,children}) {
        const ref=React.useRef(null);
        const closeRef=React.useRef(close);
        closeRef.current=close;
        React.useEffect(()=>{
          const node=ref.current;
          node.showModal();
          const onKey=e=>{
            if(e.key!=='Escape')return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            closeRef.current();
          };
          window.addEventListener('keydown',onKey,true);
          return ()=>{window.removeEventListener('keydown',onKey,true);if(node.open) node.close();};
        },[]);
        return h('dialog',{ref,className:`dsh-cs-dialog${modal?' dsh-cs-modal':''}${manager?' dsh-cs-manager':''}${viewer?' dsh-cs-viewer':''}`,'aria-labelledby':titleId,onCancel:e=>{e.preventDefault();closeRef.current();},onClick:e=>{
          if(e.target!==e.currentTarget)return;
          const r=e.currentTarget.getBoundingClientRect();
          if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) closeRef.current();
        }},children);
      }
      function Banner({close}) {
        const rect=(x,y,width,height,fill,rx=3)=>h('rect',{x,y,width,height,fill,rx});
        return h('div',{className:'dsh-cs-banner'},h('svg',{width:280,height:140,viewBox:'0 0 280 140',translate:'no','aria-hidden':true},
          rect(12,9,256,122,'#fff',11),rect(12,33,72,98,'#f3f5fa',8),rect(12,32,256,1,'#e7eaf3',0),...['#ff615a','#ffbd45','#28c946'].map((fill,i)=>h('circle',{key:fill,cx:25+i*11,cy:21,r:3,fill})),
          rect(20,45,52,7,'#e0e5f0'),rect(20,61,42,5,'#dce2ef'),rect(20,75,47,5,'#dce2ef'),rect(20,89,38,5,'#dce2ef'),h('text',{x:97,y:53,fill:'#24283b',fontSize:10,fontWeight:600},tr('添加设备','Add device')),
          rect(97,63,150,1,'#e8eaf2'),rect(97,75,19,14,'#d8e3fd',4),rect(123,77,51,4,'#b0bbd2'),rect(123,84,71,3,'#d9e0ee'),rect(219,76,28,11,'#edf0f7',6),rect(97,100,19,14,'#e5dcfd',4),rect(123,102,46,4,'#b0bbd2'),rect(123,109,60,3,'#d9e0ee'),rect(219,101,28,11,'#edf0f7',6)),ib(t('close'),'close',close));
      }
      function InviteBody({state,waiting,notice}) {
        const [copy,setCopy]=React.useState(null);
        const [,tick]=React.useReducer(n=>n+1,0), copyTimer=React.useRef(), mountedRef=React.useRef(false);
        React.useEffect(()=>{mountedRef.current=true;const id=setInterval(tick,1000);return ()=>{mountedRef.current=false;clearInterval(id);clearTimeout(copyTimer.current);};},[]);
        const active=validCode(state);
        const tailnet=active ? (state?.pairing?.directCodes || []).filter(entry=>entry.kind==='tailscale') : [];
        const direct=tailnet.find(entry=>entry.address===state?.tailscale?.selfIp) ?? tailnet[0];
        const requireTailnet=state?.config?.tailscaleOnly || state?.tailscale?.connected;
        const code=direct?.code ?? (requireTailnet ? null : active?.code);
        const mins=active ? Math.ceil((+new Date(active.expiresAt)-Date.now())/60000) : 0;
        const copied=Boolean(code && copy?.code===code && copy?.ok);
        const name=os(state);
        return h('div',{className:'dsh-cs-stack'},
          muted(h(React.Fragment,null,tr(`这台电脑：`,'This computer: '),h('strong',null,nt(cleanLabel(state?.device?.name) || name)),tr('。在另一台电脑输入下方配对码即可连接本机。',' Enter the code below on the other computer to connect to this computer.'))),
          h('div',{className:'dsh-cs-codeBox'},
            code ? h('div',{translate:'no',className:direct?'dsh-cs-directCode':'dsh-cs-shortCode'},code) : muted(waiting?t('loading'):active && requireTailnet?tr('没有可用的 Tailscale 地址，请检查内网是否已连接。','No Tailscale address is available. Check the connection.'):tr('尚未生成配对码','No pairing code yet')),
            code && muted(direct?tr(`通过 Tailscale 连接 · ${mins} 分钟内有效`,`Connects over Tailscale · Valid for ${mins} min`):tr(`仅限同一局域网 · ${mins} 分钟内有效`,`Same local network only · Valid for ${mins} min`)),
            h('div',{className:'dsh-cs-codeActions'},code && action(tr(copied?'已复制':'复制配对码',copied?'Copied':'Copy pairing code'),async()=>{
              let ok=false;
              try{await navigator.clipboard.writeText(code);ok=true;}catch{}
              if(!mountedRef.current)return;
              setCopy({code,ok});clearTimeout(copyTimer.current);
              if(ok)copyTimer.current=setTimeout(()=>setCopy(null),2000);
            },!code),ib(tr('重新生成配对码','Generate a new pairing code'),'refresh',()=>{
              if (active && !window.confirm(tr('重新生成后，旧配对码立即失效。继续吗？','The current code will stop working immediately. Generate a new code?'))) return;
              setCopy(null);void submit('pairing',{action:'refresh'});
            },waiting || !active))),
          !active && action(tr('生成配对码','Generate pairing code'),()=>void submit('pairing',{action:'create'}),waiting,true),
          copy?.code===code && copy?.ok===false && muted(t('copyFailed')),notice?.error!==undefined && h('p',{role:'alert',className:'dsh-cs-bad'},notice.error),
          muted(tr('在另一台电脑打开「设置 → 跨设备同步 → 添加设备 → 连接另一台」，选择这台电脑后输入此码，或粘贴完整配对码。连接只建立同步配对，不会开启会话管理或远程屏幕权限。','On the other computer, open Settings → Cross-device sync → Add device → Connect to another, choose this computer and enter this code, or paste the full code. Connecting only pairs sync; it does not grant session-management or remote-screen permission.')));
      }
      function formatShortCode(value) {
        const plain=String(value||'').replace(/[^A-Za-z0-9]/g,'').toUpperCase().slice(0,8);
        return plain.length>4 ? `${plain.slice(0,4)} ${plain.slice(4)}` : plain;
      }
      // The URL contains a selector for an existing invitation on the receiving
      // computer. Opening a link can only display a request, never authorize it.
      const inviteLink=(id)=>`http://127.0.0.1:3080/#dsh-connect=${id}`;
      const inviteView = new Set();
      let inviteFlight=false;
      const inviteNote=inv=>{
        const labels=[['sessions',t('sessions')],['skills',t('skills')],['models',t('models')],['plugins',tr('插件','Plugins')]].filter(([k])=>inv?.scopes?.[k]).map(([,label])=>label);
        const range=labels.length ? (inv.autoSyncEnabled ? tr(`自动同步：${labels.join('、')}。`,`Auto-sync: ${labels.join(', ')}.`) : tr(`手动同步：${labels.join('、')}。`,`Manual sync: ${labels.join(', ')}.`)) : tr('尚未开启同步内容。','No sync scopes enabled.');
        return range+tr('不授予控屏或会话管理权限。',' Screen and session management stay separate.');
      };
      const inviteExpiry=e=>tr(`${Math.max(1,Math.ceil((e.expiresAt-Date.now())/60000))} 分钟内有效`,`Valid for ${Math.max(1,Math.ceil((e.expiresAt-Date.now())/60000))} min`);
      const inviteTitle=e=>cleanLabel(e.name)||e.ip;
      async function postInvitation(action,id,ip) {
        if(inviteFlight) throw new Error(tr('正在处理上一次连接请求。','A connection request is pending.'));
        inviteFlight=true;
        try {
          const r=await request('invitations',{action,id},AbortSignal.timeout(action==='accept'?75000:20000));
          if (!live) return;
          const sent=action==='invite' && r.invitations?.outgoing?.find(x=>x.id===r.id && x.ip===ip);
          if(!/^[a-f0-9]{32}$/.test(r.id) || (action==='invite' ? !sent : r.id!==id)) throw new Error('unconfirmed');
          revision++;
          if(snapshot.state) publish({state:{...snapshot.state,invitations:r.invitations},notice:action==='accept'?{message:tr('已配对，可直接使用。','Paired and ready.')}:null});
          inviteView.forEach(fn=>fn(r.invitations));
          return true;
        } catch(error) {
          if(!error?.status) throw new Error(tr('无法确认结果，请先刷新设备列表核对。','Outcome not confirmed. Refresh the device list before retrying.'));
          throw error;
        } finally { inviteFlight=false; void refresh(); }
      }
      function InvitationRow({entry,incoming,inv,onDone}) {
        const [busy,setBusy]=React.useState(false),[err,setErr]=React.useState(''),[copied,setCopied]=React.useState(false);
        const send=async act=>{
          setBusy(true); setErr('');
          try { if(await postInvitation(act,entry.id)) onDone?.(act); }
          catch(error){ if(live)setErr(error.message); } finally{ if(live)setBusy(false); }
        };
        const copy=async()=>{try{await navigator.clipboard.writeText(entry.link);setCopied(true);}catch{setErr(tr('无法复制。请直接在另一台电脑的 DSH 中确认。','Copy unavailable. Confirm directly in DSH on the other computer.'));}};
        return h('div',{className:'dsh-cs-deviceCard'},
          spread(row(icon('laptop'),h('strong',null,nt(inviteTitle(entry)))),badge(incoming?tr('请求连接','Wants to connect'):tr('等待同意','Pending'))),
          incoming ? muted(h(React.Fragment,null,nt(entry.ip),' · ',inviteExpiry(entry))) : muted(tr(`请在对方电脑的 DSH 中确认，或在那台电脑打开邀请链接。${inviteExpiry(entry)}。`,`Confirm in DSH or open the invitation link on the other computer. ${inviteExpiry(entry)}.`)),
          incoming && muted(inviteNote(inv)),
          row(incoming ? action(busy?tr('处理中…','Working…'):tr('同意并连接','Accept & connect'),()=>void send('accept'),busy || entry.expiresAt<=Date.now(),true) :
            /^[a-f0-9]{32}$/.test(entry.id) && entry.link===inviteLink(entry.id) && action(copied?t('copied'):tr('复制邀请链接','Copy invitation link'),copy,busy),
          action(incoming?tr('拒绝','Decline'):tr('取消邀请','Cancel invite'),()=>void send(incoming?'decline':'cancel'),busy)),
          err && h('p',{role:'alert',className:'dsh-cs-bad dsh-cs-small'},err));
      }
      function QuickInvites({state,onDone}) {
        const inv=state?.invitations;
        if(!inv?.incoming?.length && !inv?.outgoing?.length) return null;
        return h('div',{className:'dsh-cs-deviceGrid'},...['incoming','outgoing'].flatMap(k=>(inv[k]||[]).map(entry=>h(InvitationRow,{key:entry.id,entry,inv,incoming:k==='incoming',onDone}))));
      }
      function InviteButton({device,state,disabled,onSent,duplicate}) {
        const [busy,setBusy]=React.useState(false), [error,setError]=React.useState('');
        if([...state.invitations?.incoming||[],...state.invitations?.outgoing||[]].some(item=>item.ip===device.ip)) return null;
        const send=async()=>{
          setBusy(true);setError('');
          try{ if(await postInvitation('invite',device.id,device.ip)) onSent?.(); }
          catch(e){if(live)setError(e.message);}finally{if(live)setBusy(false);}
        };
        return h('div',{className:'dsh-cs-deviceCard'},spread(row(icon('laptop'),h('div',{className:'dsh-cs-grow'},h('strong',{title:device.ip},nt(device.name)),muted([device.os,duplicate&&device.ip].filter(Boolean).join(' · ')))),
          action(busy?tr('发送中…','Sending…'):tr('连接','Connect'),send,disabled || busy,true)),
          error && h('p',{role:'alert',className:'dsh-cs-bad dsh-cs-small'},error));
      }
      function InvitationOverlay() {
        useLocale();
        const readHash=()=>['127.0.0.1','localhost'].includes(location.hostname) && /^#dsh-connect=([a-f0-9]{32})$/.exec(location.hash)?.[1] || '';
        const [target,setTarget]=React.useState(readHash),[data,setData]=React.useState(null),[error,setError]=React.useState(''),[hidden,hide]=React.useState(''),[message,setMessage]=React.useState('');
        const titleId=React.useId(), controller=React.useRef(null);
        function update(inv) {controller.current?.abort();setData(inv);setError('');}
        async function load() {
          if (!live || controller.current || document.visibilityState==='hidden') return;
          const current=controller.current=new AbortController();
          try {
            const inv=await request('invitations',null,AbortSignal.any([current.signal,AbortSignal.timeout(10000)]));
            if (!live || current.signal.aborted) return;
            setData(inv);setError('');
            if(snapshot.state && !inviteFlight){
              const prev=snapshot.state.invitations;
              if(JSON.stringify(prev)!==JSON.stringify(inv)) void refresh();
            }
          } catch(e){ if(live && !current.signal.aborted)setError(tr('暂时无法读取邀请。','Could not load invitations.')); }
          finally { if(controller.current===current) controller.current=null; }
        }
        React.useEffect(()=>{
          const onHash=()=>{setTarget(readHash());setData(null);void load();};
          const wake=()=>{if(document.hasFocus())void load();};
          const timer=setInterval(wake,15000);inviteView.add(update);
          window.addEventListener('focus',wake);window.addEventListener('hashchange',onHash);void load();
          return ()=>{controller.current?.abort();controller.current=null;clearInterval(timer);inviteView.delete(update);window.removeEventListener('focus',wake);window.removeEventListener('hashchange',onHash);};
        },[]);
        React.useEffect(()=>{if(message){const timer=setTimeout(()=>setMessage(''),4500);return ()=>clearTimeout(timer);}},[message]);
        const incoming=data?.incoming || [], match=incoming.find(x=>x.id===target && x.expiresAt>Date.now());
        const dismiss=()=>{ if(inviteFlight)return; if(readHash()===target) history.replaceState(history.state,'',location.pathname+location.search);setTarget('');hide(target); };
        if(target) return h(Dialog,{close:dismiss,titleId,modal:true},h('div',{className:'dsh-cs-modalBody dsh-cs-devices'},
          spread(h('h2',{id:titleId},tr('连接邀请','Connection invitation')),ib(t('close'),'close',dismiss)),
          error? h('div',{role:'alert'},error,' ',button('retry',load)) : !data ? muted(t('loading')) : match ? h(InvitationRow,{key:target,entry:match,inv:data,incoming:true,onDone:act=>{dismiss();setMessage(act==='accept'?tr('已连接到 ','Connected to ')+inviteTitle(match):tr('已拒绝连接','Connection declined'));}}) :
            h(React.Fragment,null,muted(data.outgoing?.some(x=>x.id===target)?tr('这是你发出的邀请。请在另一台电脑上打开链接。','You sent this invitation. Open the link on the other computer.'):tr('这台电脑没有对应的待确认邀请。请检查是否在目标电脑上打开，或请对方重新邀请。','No pending invitation here. Open on the intended computer or request a new invite.')),row(button('retry',load),button('close',dismiss)))));
        if(message) return h('div',{className:'dsh-cs-inviteBar',role:'status'},message);
        const pending=incoming.find(x=>x.id!==hidden && x.expiresAt>Date.now());
        if(!pending || listeners.size) return null;
        return h('div',{className:'dsh-cs-inviteBar',role:'status'},spread(row(icon('laptop'),nt(inviteTitle(pending)),tr('请求连接','wants to connect')),
          row(action(tr('查看','Review'),()=>{setTarget(pending.id);void load();},false,true),ib(t('close'),'close',()=>hide(pending.id)))));
      }
      function ConnectAnother({state,waiting,notice,close,showCode}) {
        const [list,setList]=React.useState({loading:true,data:null,error:''});
        const [selectedId,setSelectedId]=React.useState(''), [shortCode,setShortCode]=React.useState(''), [fullCode,setFullCode]=React.useState(''), [attempted,setAttempted]=React.useState('');
        const alive=React.useRef(true);
        const loadList=async()=>{
          setList(prev=>({...prev,loading:true}));
          try {
            const data=await request('devices',null,AbortSignal.timeout(10000));
            if (!alive.current) return;
            const rows=Array.isArray(data?.devices) ? data.devices.filter(d=>typeof d?.id==='string' && d.id && typeof d?.name==='string').slice(0,64).map(d=>({id:d.id,ip:d.ip,name:cleanLabel(d.name)||d.ip,os:cleanLabel(d.os)})) : [];
            setList({loading:false,data:{connected:data?.connected===true,available:data?.available===true,devices:rows},error:''});
            setSelectedId(prev=>prev && rows.some(d=>d.id===prev) ? prev : '');
          } catch(error) {
            if (alive.current) setList({loading:false,data:null,error:error?.message||''});
          }
        };
        const paired=(state.peers||[]).map(p=>p.id).join(',');
        const sent=React.useRef(null);
        React.useEffect(()=>{
          const device=sent.current;
          if(!device || !(state.peers||[]).some(p=>p.enabled && p.deviceId && p.url===`http://${device.ip}:38420` && !device.before.includes(p.id))) return;
          sent.current=null;
          publish({notice:{message:tr(`已连接到 ${device.name}`,`Connected to ${device.name}`)}});close();
        },[paired]);
        React.useEffect(()=>{alive.current=true;void loadList();return ()=>{alive.current=false;};},[paired,state.tailscale?.connected,state.server?.running]);
        const c=state?.config||{};
        const scopeNames=[['sessions',t('sessions')],['skills',t('skills')],['models',t('models')],['plugins',tr('插件','Plugins')]].filter(([key])=>c.scopes?.[key]).map(([,label])=>label);
        const scopeText=scopeNames.length ? tr(`已开启的同步范围：${scopeNames.join('、')}。`,`Enabled sync scopes: ${scopeNames.join(', ')}.`) : tr('暂无已开启的同步范围，请先在同步设置中开启。','No sync scopes are enabled yet. Enable some in Sync settings first.');
        const autoText=c.autoSyncEnabled ? tr(`自动同步已开启${c.autoSyncIntervalMinutes?`，每 ${c.autoSyncIntervalMinutes} 分钟查漏`:''}，连接后将按两端设置自动同步。`,`Auto-sync is on${c.autoSyncIntervalMinutes?`, rechecked every ${c.autoSyncIntervalMinutes} minutes`:''}; syncing starts automatically after connecting, per both sides’ settings.`) : tr('自动同步未开启；连接成功后可手动点同步。','Auto-sync is off. You can sync manually after connecting.');
        const devices=list.data?.devices||[], selected=devices.find(d=>d.id===selectedId);
        const normalizedShort=shortCode.replace(/[\s-]/g,'').toUpperCase(), validShort=/^[A-HJ-NP-Z2-9]{8}$/.test(normalizedShort);
        const pick=async()=>{ if(!selected || !validShort || waiting) return; setAttempted('pick'); if(await submit('pairing',{action:'pick',id:selected.id,code:normalizedShort})) close(); };
        const claimFull=async()=>{ const code=fullCode.trim(); if(!code || waiting) return; setAttempted('claim'); if(await submit('pairing',{action:'claim',code})) close(); };
        const onPasteShort=e=>{
          const text=e.clipboardData?.getData('text')||'', trimmed=text.trim();
          if (/(@|dsh-sync:\/\/)/i.test(trimmed) || trimmed.replace(/[\s-]/g,'').length>8) { e.preventDefault(); setAttempted(''); setFullCode(trimmed); }
          else { e.preventDefault(); setAttempted(''); setShortCode(formatShortCode(text)); }
        };
        return h('div',{className:'dsh-cs-stack'},
          h(QuickInvites,{state,onDone:act=>{if(act==='accept')close();}}),
          !state.tailscale?.connected ? h(Tailscale,{state,busy:waiting}) :
          !state.server?.enabled ? h('div',{className:'dsh-cs-stack'},muted(tr('本机已停用连接。启用后，只允许私网设备请求配对。','Connections are off. Enable private connections to receive invitations.')),action(tr('启用私网连接','Enable private connections'),()=>cfg({serverEnabled:true,tailscaleOnly:true}),waiting,true)) :
          !state.server?.running || state.server?.port!==38420 ? muted(tr('快速连接需要两台电脑使用默认同步服务。也可以在下方使用配对码。','Quick connect needs the default sync service. You can also use a code below.')) :
          h(React.Fragment,null,
            spread(h('strong',null,tr('Tailscale 上的电脑','Computers on Tailscale')),ib(tr('刷新设备列表','Refresh devices'),'refresh',()=>void loadList(),list.loading)),
            list.loading ? h('p',{role:'status'},t('loading')) : !list.data?.available ? muted(tr('暂时无法获取设备列表。检查 Tailscale 登录状态，或使用下方配对码。','Check your Tailscale sign-in or use a code below.')) :
              devices.length ? h(React.Fragment,null,muted(inviteNote(state.config)),...devices.map(device=>h(InviteButton,{key:device.id,device,state,disabled:waiting,duplicate:devices.some(d=>d.id!==device.id && d.name===device.name),onSent:()=>{sent.current={...device,before:paired.split(',')};}}))) :
                muted(tr('没有新的在线电脑。请在另一台电脑登录同一 Tailscale 网络并打开 DSH。','No new computers online. Join the same Tailscale network on the other computer and open DSH.'))),
          location.hostname==='127.0.0.1' && h('details',null,h('summary',null,tr('另一台电脑还没安装？','Not installed on the other computer?')),
            muted(tr('把插件包复制过去，解压到固定位置，在 DSH「插件 → 添加插件」选择解压后的本地目录。不会复制会话或登录信息。','Copy the package there, extract to a permanent location and choose that local folder under Plugins → Add plugin. Sessions and sign-ins are not included.')),
            exportButton(waiting),notice?.path && h('div',{role:'status'},nt(notice.path))),
          notice?.error && !attempted && h('p',{role:'alert',className:'dsh-cs-bad'},notice.error),
          h('details',null,h('summary',null,tr('旧版或配对码','Legacy or pairing code')),
          action(tr('显示本机配对码','Show this computer’s code'),showCode,waiting),
          h('div',{className:'dsh-cs-stack'},h('strong',null,tr('输入对方的 8 位码','Enter the 8-character code')),
            h('select',{className:'dsh-cs-input',value:selectedId,'aria-label':tr('配对目标','Pairing target'),onChange:e=>{setSelectedId(e.target.value);setShortCode('');setAttempted('');}},h('option',{value:''},tr('选择设备','Choose a computer')),...devices.map(d=>h('option',{key:d.id,value:d.id},`${d.name} · ${d.ip}`))),
            selected && muted(tr(`请在 ${selected.name} 的「添加设备」中显示配对码。`,`Show the code under Add device on ${selected.name}.`)),
            h('input',{className:'dsh-cs-input dsh-cs-claimInput',placeholder:'XXXX XXXX',translate:'no',spellCheck:false,autoComplete:'off',disabled:!selected,value:shortCode,onChange:e=>{setAttempted('');setShortCode(formatShortCode(e.target.value));},onPaste:onPasteShort,'aria-label':tr('对方屏幕上的 8 位码','8-character code shown on the other computer')}),
            shortCode && normalizedShort.length<8 && muted(`${normalizedShort.length}/8`),
            shortCode && normalizedShort.length===8 && !validShort && h('p',{role:'alert',className:'dsh-cs-bad dsh-cs-small'},tr('配对码字符不正确，请按对方屏幕显示重新输入。','Those characters are not valid in a pairing code. Re-enter it as shown on the other screen.')),
            muted(`${scopeText} ${autoText} ${tr('连接不会更改会话管理或控屏权限，这些仍需对方单独授权。','Connecting does not change session-management or screen-control permission; those still need separate approval there.')}`),
            action(tr('连接设备','Connect device'),pick,waiting || !selected || !validShort,true),
            attempted==='pick' && !waiting && notice?.error!==undefined && h('div',{className:'dsh-cs-stack'},h('p',{role:'alert',className:'dsh-cs-bad'},notice.error),muted(tr('若对方插件版本较旧不支持选机连接，请改用下方完整配对码（兼容旧版）。','If the other plugin is too old for pick-to-connect, use a full pairing code below (compatible with older versions).')))),
          h('div',{className:'dsh-cs-stack'},h('strong',null,tr('没有列表？粘贴完整配对码','No list? Paste a full pairing code')),
            h('form',{className:'dsh-cs-stack',onSubmit:e=>{e.preventDefault();void claimFull();}},
              h('input',{className:'dsh-cs-input',placeholder:tr('粘贴完整配对码或原始码','Paste the full or raw code'),translate:'no',spellCheck:false,autoComplete:'off',value:fullCode,onChange:e=>{setAttempted('');setFullCode(e.target.value);},'aria-label':tr('完整配对码','Full pairing code')}),
              action(tr('连接设备','Connect device'),null,waiting || !fullCode.trim(),true)),
            attempted==='claim' && !waiting && notice?.error!==undefined && h('p',{role:'alert',className:'dsh-cs-bad'},notice.error))));
      }
      function AddDevice({state,waiting,notice,initialSegment='connect',close}) {
        const titleId=React.useId();
        const [segment,setSegment]=React.useState(initialSegment==='invite' ? 'invite' : 'connect');
        return h(Dialog,{close,titleId,modal:true},h('div',{className:'dsh-cs-modalBody dsh-cs-devices',style:{textAlign:'start'}},
          spread(h('h2',{id:titleId},t('addDevice')),ib(t('close'),'close',close)),
          segment==='connect' ? h(ConnectAnother,{state,waiting,notice,close,showCode:()=>setSegment('invite')}) : h(InviteBody,{state,waiting,notice}),
          segment==='invite' && row(action(tr('返回在线设备','Back to online devices'),()=>setSegment('connect'),waiting))));
      }
      function Scopes({state,busy}) {
        const c=state.config || {}, summary=state.summary || {}, model=summary.modelPreview || {};
        const [pattern,setPattern]=React.useState(null);
        const [pluginDraft,setPluginDraft]=React.useState({}), pluginSync=c.pluginSync || {};
        const [customBundle,setCustomBundle]=React.useState('');
        const [sourceList,setSourceList]=React.useState(null);
        const source=pluginDraft.sourcePeerId ?? pluginSync.sourcePeerId ?? '';
        const trusted=pluginDraft.bundles ?? pluginSync.bundles ?? [];
        const syncVersions=pluginDraft.syncVersions ?? pluginSync.syncVersions ?? false;
        const newBundle=customBundle.trim();
        const canAddBundle=Boolean(newBundle && newBundle.length<=214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(newBundle) && !trusted.includes(newBundle) && trusted.length<64);
        const remoteChoices=sourceList?.id===source ? sourceList.choices || [] : [];
        const pluginChoices=[...new Set([...(state.pluginChoices || []), ...trusted, ...remoteChoices.map(entry=>entry.name)])].sort();
        const scope=(key,desc)=>switchRow(t(key),desc,c.scopes?.[key],value=>cfg({scopes:{...c.scopes,[key]:value}}),busy);
        const filter=(key,label)=>item(key==='includeMagpieGateway' ? h(React.Fragment,null,t(label).split('127.0.0.1:3425')[0],nt('127.0.0.1:3425'),t(label).split('127.0.0.1:3425')[1]) : t(label),null,toggle(t(label),c.modelFilter?.[key],value=>cfg({modelFilter:{...c.modelFilter,[key]:value}}),busy));
        const providers=(title,list,excluded)=>h('div',{className:'dsh-cs-stack'},muted(t(title)),row(...(list?.length?list.map(entry=>h('span',{key:entry.id,translate:'no',className:'dsh-cs-badge',title:excluded?entry.reason:entry.baseURL},`${entry.displayName || entry.id}${excluded?'':` · ${entry.modelCount}`}`)):[muted('—')])));
        const skipped=summary.skippedSymlinks || [];
        return h(React.Fragment,null,section(tr('同步内容','Sync content'),null,
          scope('sessions',tr(`${summary.sessionCount || 0} 条会话 · 包含已引用的图片和文件附件`,`${summary.sessionCount || 0} sessions · Includes referenced image and file attachments`)),
          scope('skills',h(React.Fragment,null,tr(`${summary.skillFileCount || 0} 个文件 · 自动跳过本机软件软链接`,`${summary.skillFileCount || 0} files · Local software symlinks are skipped`),skipped.length>0 && h('span',null,' · ',t('skippedLinks'),'：',nt(skipped.map(link=>typeof link==='string'?link:link.relPath || link.root).join(', '))))),scope('models',t('safeModels'))),
          section(tr('插件','Plugins'),null,
            switchRow(tr('同步可信插件','Sync trusted plugins'),tr('从指定的配对电脑同步已允许插件的启用状态。可另选自动装新版；不卸载、不降级，也不复制设置和凭据。','Follow an approved list from one paired computer. Exact-version installs and upgrades are optional. No removals, downgrades, settings or credentials.'),c.scopes?.plugins,value=>cfg({scopes:{plugins:value}}),busy),
            c.scopes?.plugins && form(async()=>{
              if(await cfg({pluginSync:{sourcePeerId:source,bundles:trusted,syncVersions}})){setPluginDraft({});setCustomBundle('');}
            },h('label',{className:'dsh-cs-field'},muted(tr('以哪台电脑的插件为准','Plugin source computer')),
              h('select',{className:'dsh-cs-input',value:source,onChange:e=>setPluginDraft(prev=>({...prev,sourcePeerId:e.target.value,syncVersions:false}))},
                h('option',{value:''},tr('这台电脑（发布清单，不接收）','This computer (share only)')),
                ...(state.peers || []).filter(p=>p.enabled && p.deviceId).map(p=>h('option',{key:p.id,value:p.id},p.name)))),
              source && row(action(tr('查看来源电脑共享的插件','Show plugins shared by the source'),async()=>{
                setSourceList({id:source,loading:true});
                try{const {choices}=await request('plugin-choices',{peerId:source},AbortSignal.timeout(25000));setSourceList({id:source,choices});}
                catch(error){setSourceList({id:source,error:error.message});}
              },busy || (sourceList?.id===source && sourceList.loading)),sourceList?.id===source && (sourceList.error ? h('span',{className:'dsh-cs-bad',role:'status'},sourceList.error) : sourceList.choices?.length===0 ? muted(tr('来源电脑暂未共享插件。','No plugins shared by the source.')) : null)),
              source && switchRow(tr('自动安装和升级注册表插件','Automatically install and upgrade registry plugins'),
                tr('两端允许的包才会从本机配置的注册表下载指定版本。不会接收对端发来的安装地址、脚本批准或本地文件。','Only packages approved on both computers are downloaded at exact versions from your local registry configuration. No peer-provided URLs, script approvals or files.'),
                syncVersions,value=>setPluginDraft(prev=>({...prev,syncVersions:value})),busy),
              h('fieldset',{className:'dsh-cs-stack'},h('legend',null,tr('允许同步的插件','Plugins allowed to sync')),
                pluginChoices.length===0 ? muted(tr('本机暂无符合条件的插件。','No eligible plugins installed on this computer.')) : pluginChoices.map(name=>
                  h('label',{key:name,className:'dsh-cs-row'},h('input',{type:'checkbox',checked:trusted.includes(name),disabled:busy,onChange:e=>{
                    const checked=e.target.checked;setPluginDraft(prev=>({...prev,bundles:checked?[...trusted,name].slice(0,64):trusted.filter(item=>item!==name)}));
                   }}),nt(name),remoteChoices.some(entry=>entry.name===name) && badge(`v${remoteChoices.find(entry=>entry.name===name).version}`)))),
              source && h('div',{className:'dsh-cs-stack'},field('trustedRegistryPackage',customBundle,setCustomBundle,{label:tr('还没安装？填注册表插件的准确包名','Not installed yet? Enter the exact registry package name'),placeholder:'name 或 @scope/name',translate:'no',autoComplete:'off',onKeyDown:e=>{if(e.key==='Enter')e.preventDefault();}}),
                action(tr('加入允许清单','Add to the allowlist'),()=>{setPluginDraft(prev=>({...prev,bundles:[...trusted,newBundle]}));setCustomBundle('');},busy || !canAddBundle)),
              muted(tr('两端各允许一次，之后自动跟随。电脑专属、本地目录和 Git 插件不通过这里安装。','Approve once on both computers. Machine-specific, local-folder and Git plugins are not installed by this feature.')),
              button('save',null,busy || !Object.keys(pluginDraft).length))),
          section(tr('模型过滤规则','Model filter rules'),null,filter('excludeLocalModels','excludeLocal'),filter('includeMagpieGateway','magpie'),
            form(async()=>{if(pattern===null)return;const excludePatterns=[...new Set(pattern.split(/[,，]/).map(term=>term.trim()).filter(Boolean))];if(await cfg({modelFilter:{...c.modelFilter,excludePatterns}}))setPattern(null);},field('patterns',pattern ?? c.modelFilter?.excludePatterns?.join(', '),setPattern),button('save',null,busy || pattern===null)),providers('included',model.syncedProviders),providers('excluded',model.skippedLocalProviders,true)));
      }
      function PackageUpdates({state,busy}) {
        const update=state.packageUpdates || {}, local=state.config?.packageUpdates || {};
        const [draft,setDraft]=React.useState({}), [copied,setCopied]=React.useState(false);
        const tokenRef=React.useRef(null);
        const wasPublic=local.transport==='github-public';
        const mode=draft.mode ?? (wasPublic ? 'public' : local.mode) ?? 'off';
        const transport=draft.transport ?? (wasPublic ? 'peer' : local.transport) ?? 'peer';
        const repository=draft.repository ?? (wasPublic ? '' : local.repository) ?? '';
        const sourcePeerId=draft.sourcePeerId ?? local.sourcePeerId ?? '';
        const publicKey=draft.publicKey ?? (wasPublic ? '' : local.publicKey) ?? '';
        const ready=mode==='off' || mode==='public' || ((transport!=='github' || Boolean(repository.trim())) && (mode!=='follow' || Boolean(publicKey.trim() && (transport==='github' || sourcePeerId))));
        const selection=mode==='public' ? {mode:'follow',transport:'github-public'} : {mode,transport,repository:repository.trim(),sourcePeerId,publicKey:publicKey.trim(),...(mode==='publish' && {confirmPublish:true})};
        const phase=({idle:tr('未开启','Off'),local:tr('本机调试版，未发布','Local build, not published'),checking:tr('正在检查','Checking'),publishing:tr('正在发布','Publishing'),published:tr('已发布到 GitHub','Published on GitHub'),current:tr('已是最新版','Up to date'),available:tr('等待空闲后更新','Waiting until idle'),applying:tr('正在更新','Updating'),applied:tr('已更新','Updated'),error:tr('暂未更新','Update unavailable')})[update.phase];
        return section(tr('插件自动更新','Plugin updates'),null,
          muted(tr('公开版从 GitHub 下载并验证完整插件，无需令牌。也可以选择自己的发布电脑。','Get the signed full bundle from GitHub without a token, or use your own publisher.')),
          h('a',{href:'https://github.com/cromanenslow/dsh-remote-connect',target:'_blank',rel:'noopener noreferrer'},tr('完整源码 · AGPL-3.0','Full source · AGPL-3.0')),
          update.phase==='paused' && muted(tr('旧发布设置已暂停。保存后才会向原渠道签发同步核心。','Legacy publishing is paused. Save to sign and distribute the core again.')),
          muted([phase,update.version && `v${update.version}`,update.availableVersion && `→ v${update.availableVersion}`].filter(Boolean).join(' · ')),
          update.detail && h('p',{className:'dsh-cs-bad',role:'status'},update.detail),
          form(async()=>{if(await cfg({packageUpdates:selection}))setDraft({});},
            h('label',{className:'dsh-cs-field'},muted(tr('这台电脑的角色','This computer’s role')),
              h('select',{className:'dsh-cs-input',value:mode,onChange:e=>setDraft(prev=>({...prev,mode:e.target.value}))},
                h('option',{value:'off'},tr('关闭','Off')),
                h('option',{value:'public'},tr('跟随 GitHub 公开版（无需令牌）','Follow public GitHub releases (no token)')),
                h('option',{value:'publish'},tr('作为发布电脑','Publish from this computer')),
                h('option',{value:'follow'},tr('自动跟随发布电脑','Follow a publisher automatically')))),
            mode==='public' && muted(tr('仅接收 cromanenslow/dsh-remote-connect 的签名正式版，约每小时检查一次。同步或共享屏幕时暂缓安装。','Only signed stable releases from cromanenslow/dsh-remote-connect. Checks about hourly and waits while syncing or sharing your screen.')),
            mode==='public' && local.mode==='publish' && muted(tr('切换后本机不再向设备发布更新，原仓库的一次批准接入授权会撤销。','Switching stops local publishing and revokes old repository bootstrap grants.')),
            mode!=='off' && mode!=='public' && h('label',{className:'dsh-cs-field'},muted(tr('更新来源','Update source')),
              h('select',{className:'dsh-cs-input',value:transport,onChange:e=>setDraft(prev=>({...prev,transport:e.target.value}))},
                h('option',{value:'peer'},tr('配对设备（Tailscale）','Paired device (Tailscale)')),
                h('option',{value:'github'},tr('私有 GitHub Releases','Private GitHub Releases')))),
            mode!=='off' && mode!=='public' && transport==='github' && field('githubRepository',repository,v=>setDraft(prev=>({...prev,repository:v})),{label:tr('私有 GitHub 仓库（所有者/仓库名）','Private GitHub repository (owner/name)'),placeholder:'owner/dsh-cross-sync',translate:'no'}),
            mode==='follow' && h(React.Fragment,null,
              transport==='peer' && h('label',{className:'dsh-cs-field'},muted(tr('发布电脑','Publisher')),
                h('select',{className:'dsh-cs-input',value:sourcePeerId,onChange:e=>setDraft(prev=>({...prev,sourcePeerId:e.target.value}))},
                  h('option',{value:''},tr('选择已配对设备','Choose a paired device')),
                  ...(state.peers || []).filter(peer=>peer.deviceId && peer.enabled).map(peer=>h('option',{key:peer.id,value:peer.id},peer.name)))),
              field('updatePublicKey',publicKey,v=>setDraft(prev=>({...prev,publicKey:v})),{label:tr('发布公钥（首次设置时粘贴）','Publisher public key (setup only)'),translate:'no',autoComplete:'off'})),
            button('save',null,busy || !ready || (!Object.keys(draft).length && update.phase!=='paused'))),
          local.transport==='github' && local.mode!=='off' && !Object.keys(draft).length && h(React.Fragment,null,
            muted(local.mode==='publish'?tr('本机令牌仅限该仓库：Contents 读写、Administration 只读，不会同步到其他设备。','Use a local token for this repo only: Contents read/write, Administration read. It is never synced.'):
              tr('接收端只需要该仓库的 Contents 只读令牌，不用发布端令牌。','Use a Contents read-only token for this repo, not the publisher’s token.')),
            form(async()=>{const token=tokenRef.current?.value.trim();if(token && await submit('github-update-token',{action:'set',token}) && tokenRef.current)tokenRef.current.value='';},
              h('label',{className:'dsh-cs-field'},muted(update.githubCredentialConfigured?tr('已保存令牌 · 可更换','Token saved · Replace if needed'):tr('GitHub 细粒度访问令牌','Fine-grained GitHub access token')),
                h('input',{ref:tokenRef,className:'dsh-cs-input',type:'password',required:true,autoComplete:'new-password',spellCheck:false,translate:'no'})),button('save',null,busy)),
            update.githubCredentialConfigured && action(tr('移除本机令牌','Remove local token'),()=>submit('github-update-token',{action:'clear'}),busy)),
          update.publicKey && item(tr('发布公钥','Publisher public key'),h('div',null,muted(nt(update.publicKey)),update.fingerprint && muted(nt(update.fingerprint))),
            action(copied?t('copied'):tr('复制公钥','Copy public key'),async()=>{try{await navigator.clipboard.writeText(update.publicKey);setCopied(true);}catch{setCopied(false);}},busy)));
      }
      function Timing({state,busy}) {
        const [draft,setDraft]=React.useState({}), c=state.config || {};
        const value=(key,label,options)=>field(label,draft[key] ?? c[key],v=>setDraft(prev=>({...prev,[key]:v})),{required:true,...options});
        return section(tr('查漏间隔与端口','Recheck interval & port'),null,form(async()=>{
          const patch={...draft};for(const k of ['autoSyncIntervalMinutes','listenPort'])if(k in patch)patch[k]=Number(patch[k]);
          if('deviceName' in patch)patch.deviceName=patch.deviceName.trim();
          if(await cfg(patch))setDraft({});
        },value('autoSyncIntervalMinutes','interval',{type:'number',min:1}),value('deviceName','name'),value('listenPort','port',{type:'number',min:1,max:65535,translate:'no'}),button('save',null,busy || !Object.keys(draft).length)),
        item(tr('在其他电脑上安装此插件','Install this plugin on another computer'),muted(tr('导出到本机桌面，复制到另一台 Windows 或 Mac 电脑，解压后按本地目录安装。','Export to this computer’s desktop. Copy to another Windows PC or Mac, extract and install as a local directory.')),exportButton(busy)));
      }
      function Mappings({ state, busy }) {
        const [draft, setDraft] = React.useState({ key:'', localPath:'', label:'' });
        const [error, setError] = React.useState(false);
        const mappings = state.config?.workspaceMappings || [];
        return card('mappings', muted(t('mappingHint')),
          ...mappings.map(mapping => h('div', { key:mapping.key, className:'dsh-cs-item' }, spread(
            h('div', { className:'dsh-cs-grow' }, row(h('strong', null, mapping.key), mapping.label && badge(mapping.label)), muted(nt(mapping.localPath))),
            button('remove', () => cfg({ workspaceMappings:mappings.filter(item => item.key !== mapping.key) }), busy)))),
          state.localWorkspaces?.length ? h('div', { className:'dsh-cs-stack' }, muted(t('quickAdd')), row(...state.localWorkspaces.map(ws => h('button', {
            key:ws.id, type:'button', className:'dsh-cs-button', title:ws.path, onClick:() => { const name = ws.path.split(/[\\/]/).filter(Boolean).pop() || ws.title || ''; setDraft({ key:name, localPath:ws.path, label:ws.title || '' }); setError(false); },
          }, ws.title || nt(ws.path))))) : null,
          form(async () => {
            const mapping = Object.fromEntries(Object.entries(draft).map(([key,value]) => [key,value.trim()]));
            if (!mapping.key || !mapping.localPath || mappings.some(item => item.key === mapping.key)) { setError(true); return; }
            if (await cfg({ workspaceMappings:[...mappings, mapping] })) setDraft({ key:'', localPath:'', label:'' });
          }, ...[['key','key',true],['localPath','path',true],['label','label',false]].map(([key,label,required]) => field(label, draft[key], value => { setError(false); setDraft(prev => ({ ...prev,[key]:value })); }, { required })), button('add', null, busy || !draft.key.trim() || !draft.localPath.trim())),
          error && h('p', { role:'alert', className:'dsh-cs-bad' }, t('duplicateKey')));
      }
      function History({ state, quick }) {
        const entries = [...(state.history || [])].sort((a,b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, quick ? 1 : 12);
        const counts = data => [...['sessions','skills','models'].map(key => `${t(key)} ${data?.[key] ?? 0}`),
          ...(data?.attachments ? [`${tr('附件','Attachments')} ${data.attachments}`] : []), ...(data?.plugins ? [`${tr('插件','Plugins')} ${data.plugins}`] : [])].join(' · ');
        const content = entries.length ? entries.map(item => h('div', { key:item.id, className:'dsh-cs-item dsh-cs-stack' },
          spread(row(h('strong', null, item.peerName || item.peerId), badge(t(item.ok ? 'succeeded' : 'failed'), item.ok ? 'dsh-cs-good' : 'dsh-cs-bad'), item.changedOnly && badge(tr('变动同步','On change')), item.dryRun && badge(t('dryRun')), item.forkedSessions>0 && badge(`${t('forked')} · ${item.forkedSessions}`)), muted(date(item.finishedAt || item.startedAt))),
          muted(`${t('pulled')}: ${counts(item.pulled)}`), muted(`${t('pushed')}: ${counts(item.pushed)}`), Boolean(item.forkedSessions || item.skipped) && muted([item.forkedSessions && `${t('forked')}: ${item.forkedSessions}`, item.skipped && `${t('skipped')}: ${item.skipped}`].filter(Boolean).join(' · ')),
          item.pending>0 && muted(tr(`${item.pending} 项待处理`,`${item.pending} pending`)),
          item.error && h('p', { className:'dsh-cs-bad' }, describeError(item.error)), item.notes?.length ? h('details',null,h('summary',null,tr(`查看 ${item.notes.length} 条详情`,`Details (${item.notes.length})`)),...item.notes.map((note,i)=>h('p',{key:i,className:'dsh-cs-muted dsh-cs-small'},describeError(note)))) : null,
          ...(item.pluginResults || []).filter(entry=>entry.status!=='unchanged').map(entry=>h('p',{key:entry.name,className:'dsh-cs-muted'},nt(`${entry.name}@${entry.version}`),' · ',
             ({'not-installed':tr('本机未安装','Not installed here'),'version-mismatch':tr('两端版本不同','Version differs'),'not-allowlisted':tr('本机未允许','Not allowed here'),
                'version-backoff':tr('稍后再试','Will retry later'),'unsupported-platform':tr('本机平台不支持','Unsupported platform'),
                'incompatible-version':tr('不兼容本机 DSH 版本','Incompatible with this DSH version')})[entry.reason]
             ?? ({applied:entry.versionAction==='install'?tr('已安装','Installed'):entry.versionAction==='upgrade'?tr('已升级','Upgraded'):tr('已同步','Synced'),pending:tr('重启后生效','Restart required'),failed:tr('应用失败','Failed'),blocked:tr('未更改','Not changed'),skipped:tr('已跳过','Skipped')})[entry.status] ?? entry.status)))) : [muted(t('noHistory'))];
        return quick ? h('section', null, h('h3', null, t('latest')), ...content) : card('history', ...content);
      }
      // One metadata subscription for the whole sidebar. It never binds a
      // Session or requests the settings endpoint (which also holds pairing data).
      const deviceListeners = new Set();
      let deviceData = null, deviceController, deviceTimer, deviceRetry, deviceRead = 0;
      const deviceWrites = new AbortController();
      const loadDevices = async () => {
        if (!live || !deviceListeners.size) return;
        const controller = new AbortController();
        deviceController?.abort(); deviceController = controller;
        clearTimeout(deviceRetry);
        try {
          const data = await request('session-devices', null, controller.signal);
          if (!live || controller.signal.aborted) return;
          deviceData = { ...data, byId:new Map(data.devices.map(d => [d.id,d])) };
          deviceRead = Date.now();
        } catch (error) {
          if (!live || controller.signal.aborted) return;
          deviceData = { failed:true, denied:error.status===403 || error.status===401 };
        }
        deviceListeners.forEach(fn => fn());
        if (deviceListeners.size && !deviceData.failed) deviceRetry = setTimeout(() => {
          if (document.visibilityState === 'visible') void loadDevices();
        }, 30000);
      };
      function queueDevices() {
        if (!live || !deviceListeners.size || deviceTimer || document.visibilityState === 'hidden') return;
        deviceTimer = setTimeout(() => { deviceTimer = null; void loadDevices(); }, 850);
      }
      function watchDevices(fn) {
        deviceListeners.add(fn);
        if (deviceListeners.size === 1) void loadDevices();
        return () => { deviceListeners.delete(fn); if (!deviceListeners.size) { clearTimeout(deviceRetry); deviceController?.abort(); } };
      }
      ctx.effect(() => {
        let observed = '';
        const off = ctx.sessions.list.subscribe(() => {
          const { ids, byId } = ctx.sessions.list.getSnapshot();
          const key = ids.map(id => id+':'+byId[id]?.updatedAt).join('|');
          if (key !== observed) { observed = key; queueDevices(); }
        });
        document.addEventListener('visibilitychange',queueDevices);
        window.addEventListener('focus',queueDevices);
        return () => {
          off(); document.removeEventListener('visibilitychange',queueDevices); window.removeEventListener('focus',queueDevices);
          deviceController?.abort(); deviceWrites.abort(); clearTimeout(deviceTimer); clearTimeout(deviceRetry); deviceListeners.clear();
        };
      });
      const useDevices = () => React.useSyncExternalStore(watchDevices, () => deviceData);
      const deviceName = (data, id) => {
        const d = data.byId.get(id);
        return d?.label || d?.name || tr('未知','Unknown');
      };
      const evidence = (data, item, field) => (item[`${field}Historical`] ? '≈ ' : '') + deviceName(data,item[field]);
      const isRemote = (data,id) => id && id !== data.localId;
      const mounted = new Set();
      function SourceBadge({ sessionId }) {
        useLocale();
        const data = useDevices();
        const item = data?.rows?.[sessionId] || {}, id = item.first || item.via;
        React.useEffect(()=>{
          // Acknowledge only the mounted device label, not the conversation.
          if (!live || !data?.confirmDisplay || !item.first || !data.byId.has(item.first)) return;
          const key = `${data.displayRevision}:${item.first}`;
          if (mounted.has(key)) return;
          mounted.add(key);
          void request('device-rendered',{revision:data.displayRevision,device:item.first},deviceWrites.signal).catch(()=>mounted.delete(key));
        },[data,item.first]);
        if (!data || data.denied) return null;
        if (data.failed) return h('span',{className:'dsh-cs-source','aria-label':tr('设备信息暂不可用','Device info unavailable')},'–');
        const name = deviceName(data,id);
        const token = name.match(/(?:^|\s)(M\d+|Win(?:dows)?)$/i)?.[1]?.replace(/^Windows$/i,'Win');
        const short = !id ? '?' : token || (Array.from(name).length > 5 ? Array.from(name).slice(0,4).join('') + '…' : name);
        const desc = item.first ? tr('创建于 ','Created on ') + evidence(data,item,'first')
          : item.via ? tr('同步自 ','Received from ') + name : tr('创建设备未知','Unknown origin');
        const description = desc + tr('，最近编辑：',', last edited on: ') + evidence(data,item,'last');
        return h('span',{ className:'dsh-cs-source',translate:'no','aria-label':description,title:description,
          'data-side':!id ? 'unknown' : isRemote(data,id) ? 'peer' : 'local' },
          !item.first && item.via ? '↓' : item.firstHistorical ? '≈' : '',short);
      }
      function SourceHover({ sessionId }) {
        useLocale();
        const data = useDevices();
        if (!data || data.denied) return null;
        if (data.failed) return h('div',{className:'dsh-cs-source-details'},tr('设备信息暂不可用，可在跨设备同步设置中重试。','Device info unavailable. Retry in Cross-device sync settings.'));
        const item = data.rows[sessionId] || {};
        return h('div',{className:'dsh-cs-source-details'},
          h('div',null,tr('创建于：','Created on: '),nt(evidence(data,item,'first'))),
          h('div',null,tr('最近编辑：','Last edited on: '),nt(evidence(data,item,'last'))),
          item.via && h('div',null,!item.first && '↓ ',tr('同步自：','Received from: '),nt(deviceName(data,item.via)),item.fork && tr(' · 分叉副本',' · Fork')),
          (item.firstHistorical || item.lastHistorical) && h('div',null,tr('≈ 按历史运行环境匹配','≈ Historical environment match')));
      }
      function LabelForm({ device, local, publisher }) {
        const original = device.inherited ? '' : device.label;
        const [text, setText] = React.useState(original), [state, set] = React.useState('');
        const [share, setShare] = React.useState(device.shared);
        const shareText = tr('共享简称','Share name');
        return form(async()=>{
          if (state==='busy') return;
          set('busy');
          try {
            const saved=await request('device-label',{ deviceId:device.id, label:text.trim(),share:!!publisher && share },deviceWrites.signal);
            await loadDevices(); set(saved.queued?'queued':'done');
          } catch { if(live) set('failed'); }
        },field('name',text,v=>{setText(v);set('');},{maxLength:32,placeholder:device.inherited?device.label:device.name,disabled:state==='busy',label:device.name+(local?tr('（本机）',' (this computer)'):'')}),
        publisher && h('label',{className:'dsh-cs-row'},h('input',{type:'checkbox',checked:!!share,'aria-label':`${device.name} · ${shareText}`,disabled:state==='busy',onChange:e=>{setShare(e.target.checked);set('');}}),shareText),
        action(t('save'),null,state==='busy'||(share&&!text.trim())||(text.trim()===original && share===device.shared)),
        share && !text.trim() && h('span',{role:'status',className:'dsh-cs-muted dsh-cs-small'},tr('请先填写要共享的简称。','Enter a name to share.')),
        (state==='done'||state==='queued') && h('span',{role:'status',className:'dsh-cs-muted dsh-cs-small'},state==='queued'?tr('本机已保存。可在「设备」卡片的「更多与高级操作」中点「测试」核实对端显示。','Saved locally. Use Test under More & advanced on the device card to confirm remote display.'):tr('已保存到本机。','Saved locally.')),
        state==='failed' && h('span',{role:'alert',className:'dsh-cs-bad'},tr('未保存，请重试','Could not save. Try again.')));
      }
      function DeviceSettings({useSessions,useWorkspaces,close}) {
        const data = useDevices();
        const [expanded, setExpanded] = React.useState(false);
        React.useEffect(()=>{ if (Date.now()-deviceRead > 3000) queueDevices(); },[]);
        const pane = (...children) => h('section',{className:'dsh-cs-card dsh-cs-browser'},h('h2',null,tr('会话设备标记','Session device labels')),...children);
        if (!data) return pane(h('p',{role:'status'},t('loading')));
        if (data.denied) return pane(h('p',{role:'status'},tr('请在设备所有者的界面查看。','Available to the device owner only.')));
        if (data.failed) return pane(h('p',{role:'alert'},tr('无法读取设备记录，请检查本机连接。','Unable to read device history. Check your connection.')),action(t('retry'),loadDevices));
        return pane(
          muted(tr('对话旁显示创建设备，悬停看最近续聊设备。≈ 表示历史匹配，↓ 表示同步来源，? 表示未知。','The badge shows the creator. Hover for the last edit. ≈ Historical match · ↓ Sender only · ? Unknown.')),
          data.fault && h('p',{className:'dsh-cs-warn',role:'alert'},tr('设备记录存储异常，部分标记可能缺失。','Some device history may not be saved.')),
          h('details',null,h('summary',null,data.publisher?tr('设备简称与共享','Device names and sharing'):tr('设备简称（仅本机）','Device names (local only)')),
            h('p',{className:'dsh-cs-small dsh-cs-muted dsh-cs-explain'},data.publisher?tr('勾选本机和指定的已配对电脑，逐行保存。只共享简称和历史标记，不含标题或正文，不增加权限。关闭共享不会撤回已发数据。','Select this computer and the paired recipients, then save each row. Sharing sends names and labels only, never chat text, titles or permissions. Turning it off cannot recall delivered data.'):tr('共享简称由发布端管理。本机简称优先，清空后恢复共享简称或设备原名。','The publisher manages shared names. Local overrides take priority. Clear to restore the shared or original name.')),
            data.devices.map(d=>h(LabelForm,{key:d.id,device:d,local:d.id===data.localId,publisher:data.publisher}))),
          h('details',{onToggle:e=>setExpanded(e.currentTarget.open)},h('summary',null,tr('筛选会话','Filter chats')),
            expanded && h(DeviceFilter,{data,useSessions,useWorkspaces,close})));
      }
      function DeviceFilter({ data, useSessions, useWorkspaces, close }) {
        const sessions = useSessions(x=>x), workspaces = useWorkspaces(x=>x);
        const [filters, change] = React.useState({by:'first',device:'',search:''});
        const [error,setError] = React.useState(false);
        const update = patch => { setError(false); change(prev=>({...prev,...patch})); };
        const archive = new Set(workspaces.archivedSessionIds), projects = new Map();
        for (const ws of workspaces.items) for (const id of ws.sessionIds) projects.set(id,ws.title);
        const { by,device,search } = filters, query = search.trim().toLowerCase();
        const items = sessions.ids.map(id=>sessions.byId[id]).filter(s=>s && !s.blank && !archive.has(s.id) && !['subagent','side'].includes(s.origin))
          .map(s=>({ ...s, project:projects.get(s.id), info:data.rows[s.id] || {},
            displayTitle:s.displayTitle && s.displayTitle !== s.id ? s.displayTitle : tr('未命名对话','Untitled chat') }))
          .filter(s=>!query || [s.displayTitle,s.project].some(x=>x?.toLowerCase().includes(query)))
          .sort((a,b)=>(b.info.time || 0)-(a.info.time || 0));
        const group = item => item.info[by] || '?';
        const choices = [['',tr('全部','All')],...data.devices.filter(d=>by!=='via'||d.id!==data.localId).map(d=>[d.id,deviceName(data,d.id)+(data.localId===d.id?tr('（本机）',' (here)'):'')]),['?',by==='via'?tr('无接收记录','No record'):tr('未知','Unknown')]];
        const selected = choices.some(([id])=>id===device) ? device : '';
        const visible = items.filter(s=>!selected || group(s)===selected);
        const fieldName = tr('筛选依据','Filter by');
        function cell(s,key) {
          const label = evidence(data,s.info,key);
          return h('span',{className:isRemote(data,s.info[key])?'dsh-cs-record-peer':'',title:label},
            h('span',{className:'dsh-cs-mobile-only'},key==='first'?tr('创建 ','Created '):tr('编辑 ','Edited ')),nt(label));
        }
        return h(React.Fragment,null,
          h('p',{className:'dsh-cs-muted dsh-cs-small dsh-cs-explain'},tr('点一行打开会话。仅显示本机未归档的搜索结果，按最后一条用户消息时间排序。','Select a row to open a chat. Unarchived matches on this computer, sorted by the last user message.')),
          h('div',{className:'dsh-cs-filters'},h('select',{className:'dsh-cs-input','aria-label':fieldName,value:by,onChange:e=>update({by:e.target.value})},
            h('option',{value:'first'},tr('创建设备','Created on')),h('option',{value:'last'},tr('最近编辑设备','Last edited on')),h('option',{value:'via'},tr('同步自','Received from'))),
          h('input',{type:'search',className:'dsh-cs-input',placeholder:tr('搜索对话标题或工作区','Search titles or workspaces'),'aria-label':tr('搜索对话','Search chats'),value:search,onChange:e=>update({search:e.target.value})}),
          action(tr('重置','Reset'),()=>update({by:'first',device:'',search:''}),!search && !device && by==='first')),
          h('div',{role:'group',className:'dsh-cs-options','aria-label':tr('选择设备','Select device')},choices.map(([id,label])=>h('button',{type:'button',key:id,className:'dsh-cs-button',
            'aria-pressed':selected===id,onClick:()=>update({device:id})},nt(label),' · ',items.filter(s=>!id || group(s)===id).length))),
          error && h('p',{role:'alert'},tr('无法打开这条对话，请检查它是否仍在列表中。','Could not open this chat. Check whether it is still listed.')),
          visible.length===0 ? h('div',{role:'status',className:'dsh-cs-empty'},tr('没有符合条件的对话','No matching chats')) : h('div',{className:'dsh-cs-results'},
            h('div',{className:'dsh-cs-record dsh-cs-record-heading dsh-cs-muted dsh-cs-small'},h('span',{role:'status'},tr(`对话 · ${visible.length}`,`Chats · ${visible.length}`)),h('span',null,tr('创建设备','Created on')),h('span',null,tr('最近编辑设备','Last edited on')),h('span',null,tr('消息时间','Last msg.'))),
            visible.map(s=>h('button',{type:'button',key:s.id,className:'dsh-cs-record',onClick:()=>{
              try { ctx.uiWorkspace.openSession(s.id); close(); } catch { setError(true); }
            }},h('span',null,h('span',{className:'dsh-cs-record-title',title:s.displayTitle},nt(s.displayTitle)),
              h('span',{className:'dsh-cs-muted dsh-cs-small'},[s.project,s.info.fork && tr('分叉副本','Fork'),s.info.via && (by==='via'||s.info.via!==s.info.first) && tr('同步自 ','Received from ')+deviceName(data,s.info.via)].filter(Boolean).join(' · '))),
            cell(s,'first'),cell(s,'last'),h('span',{className:'dsh-cs-small dsh-cs-muted',title:s.info.time ? new Date(s.info.time).toLocaleString() : undefined},s.info.time ? date(s.info.time) : '—')))));
      }
      function CrossSyncSettingsPage({useSessions,useWorkspaces,close}) {
        useLocale();
        const {state,waiting,notice,loadError}=useSnapshot();
        const [tab,setTab]=React.useState(0);
        const busy=waiting || Boolean(state?.syncing?.active), count=state?.peers?.length || 0;
        const labels=[t('devicesTab'),tr('设备权限','Device permissions'),tr('高级设置','Advanced')];
        return h('div',{className:'dsh-cs-page'},h('h1',null,t('navLabel')),
          h('div',{role:'tablist',className:'dsh-cs-tabs','aria-label':t('navLabel')},...labels.map((label,i)=>h('button',{key:i,type:'button',role:'tab',className:'dsh-cs-button','aria-selected':tab===i,onClick:()=>setTab(i)},label,i===0 && count>0 && badge(count)))),
          h(Progress,{state}),h(Feedback,{notice,loadError}),
          tab===0 ? h(DeviceHome,{}) : state ? (tab===1 ? h(Device,{state,busy}) : h(React.Fragment,null,h(DeviceSettings,{useSessions,useWorkspaces,close}),h(Scopes,{state,busy}),h(LegacySessions,{state,busy}),h(PackageUpdates,{state,busy}),h(Mappings,{state,busy}),h(Timing,{state,busy}),h(History,{state}))) : !loadError && h('div',{role:'status'},t('loading')));
      }
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({ name:'settings.section', id:'cross-sync', order:85, label:() => t('navLabel'), locale:'crossSync' }, CrossSyncSettingsPage)));
      ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name:'settings.section.icon', id:'cross-sync' }, CrossSyncNavIcon)));
      ctx.effect(() => ctx.slots.inject('settings.remoteConnection.extensions', () => ctx.slots.register({ name:'settings.remoteConnection.extensions', id:'cross-sync-remote-devices', order:100 }, RemoteConnectionDevices)));
      const badgeId = 'cross-sync-devices';
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({name:'shell.overlay',id:'cross-sync-invitations'},InvitationOverlay)));
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({name:'shell.overlay',id:'cross-sync-manager'},ManagerOverlay)));
      ctx.effect(() => ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({name:'sidebar.workspaces.session.menu.item',id:'cross-sync-manage-elsewhere',order:500},ManagerEntry)));
      ctx.effect(() => ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({ name:'sidebar.session.row.trailing', id:badgeId, order:20 }, SourceBadge)));
      ctx.effect(() => ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({ name:'sidebar.session.row.hover', id:badgeId, order:20 }, SourceHover)));
    } };
  },
});

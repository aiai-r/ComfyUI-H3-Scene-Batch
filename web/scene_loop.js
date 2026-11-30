import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { writePrompt } from "./dasiwa_prompt.js";

// For each image in a folder: a new 15s take from scene 1, then scenes 2-4 continue the latest output.
// Prompts come from H3 DaSiWa Prompt's LLM. Only the last scene's video is saved to output.
const TYPE = "H3SceneLoop";
const SCENES = ["scene1", "scene2", "scene3", "scene4"];

const graphNodes = () => (app.rootGraph ?? app.graph)?._nodes ?? [];
const widget = (node, name) => node.widgets?.find(w => w.name === name);

async function post(path, body) {
  const response = await api.fetchApi(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `${path} に失敗しました。`);
  return data;
}

// {a|b|c} -> one of them, innermost first so nesting works.
function pickRandom(text) {
  let previous;
  do {
    previous = text;
    text = text.replace(/\{([^{}]*)\}/g, (_, body) => { const options = body.split("|"); return options[Math.floor(Math.random() * options.length)]; });
  } while (text !== previous);
  return text.trim();
}

function imageSize(value) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve({ source_width: img.naturalWidth, source_height: img.naturalHeight });
    img.onerror = () => resolve({});
    img.src = api.apiURL(`/view?${new URLSearchParams({ filename: value.split("/").pop(), subfolder: "h3_scene_loop", type: "input" })}`);
  });
}

// Puts the image in the Director's first image slot (replacing what is there).
function setImage(state, value, size) {
  const image = state.items.filter(item => item.type === "image").sort((a, b) => a.slot - b.slot)[0];
  if (image) Object.assign(image, { value, thumbnail: null, ...size });
  else state.items.push({ id: `image-${Date.now()}-${state.items.length}`, enabled: true, order: state.items.length, slot: 0, start: 0, duration: 1, type: "image", value, thumbnail: null, ...size });
}

const savedBySession = new Map();
api.addEventListener("df_h3_continuity_saved", ({ detail }) => savedBySession.set(detail.session, detail.clip_id));

async function waitDone(promptId) {
  while (true) {
    const response = await api.fetchApi(`/history/${encodeURIComponent(promptId)}`);
    if (!response.ok) throw new Error("実行履歴を取得できません。");
    const history = (await response.json())[promptId];
    if (history?.status?.status_str === "error") {
      const failure = history.status.messages?.find(([name]) => name === "execution_error")?.[1];
      throw new Error(failure?.exception_message ?? "生成が失敗または中止されました。");
    }
    if (history?.status?.completed) return;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

let busy = false;
async function run(node, notify) {
  if (busy) throw new Error("一括生成中です。");
  const folder = String(widget(node, "image_folder")?.value ?? "").trim();
  const scenes = SCENES.map(name => String(widget(node, name)?.value ?? "").trim());
  const empty = scenes.findIndex(text => !text);
  if (empty >= 0) throw new Error(`シーン${empty + 1}の日本語指示が空です。`);
  const helpers = graphNodes().filter(n => n.type === "H3DaSiWaPrompt");
  if (helpers.length !== 1) throw new Error("LLM設定に使うH3 DaSiWa Prompt (LLM)を1つだけ置いてください。");
  const directors = graphNodes().filter(n => n.comfyClass === "MiniMaxH3Director" && n.mode === 0);
  if (directors.length !== 1) throw new Error("有効なMiniMaxH3 Directorを1つだけ置いてください。");
  const forge = directors[0].__dasiwaH3Forge, state = directors[0].__dasiwaH3State?.();
  if (!forge || !state) throw new Error("MiniMaxH3 Directorの画面が読み込まれていません。");
  // Any Director setter writes the edited state into the node's widgets.
  const commit = () => forge.setUseReferences(Boolean(state.continuity?.use_references));
  busy = true;
  try {
    const { images } = await post("/h3_scene_loop/images", { folder });
    if (!images.length) throw new Error("画像フォルダに画像（png/jpg/webp）がありません。");
    const used = new Set();
    for (const [index, name] of images.entries()) {
      const { value } = await post("/h3_scene_loop/stage", { folder, name });
      setImage(state, value, await imageSize(value));
      // New take: no source, and keep it as a checkpoint so scene 2 can continue it.
      Object.assign(state.continuity ??= {}, { capture: true, source_kind: "checkpoint", source_id: "", source_video_id: "", source_video: null });
      commit();
      for (const [scene, text] of scenes.entries()) {
        const where = `画像 ${index + 1}/${images.length}（${name}）シーン ${scene + 1}/${scenes.length}`;
        const instruction = pickRandom(text);
        notify(`${where}：Prompt作成中…\n${instruction}`);
        await writePrompt(helpers[0], text => notify(`${where}：${text}`), instruction);
        const template = await app.graphToPrompt();
        const last = scene === scenes.length - 1;
        for (const n of Object.values(template.output)) if (n.class_type === "DaSiWa_EnhancedVideoCombine") n.inputs.save_output = last;
        const session = state.continuity.session;
        savedBySession.delete(session);
        notify(`${where}：生成中…\n${instruction}`);
        const response = await api.fetchApi("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: template.output, client_id: api.clientId, extra_data: { extra_pnginfo: { workflow: template.workflow } } }) });
        const queued = await response.json();
        if (!response.ok) throw new Error(`キュー登録失敗: ${JSON.stringify(queued.node_errors ?? queued.error ?? queued)}`);
        await waitDone(queued.prompt_id);
        if (last) break;
        // The websocket notice can be missed; the saved data on disk is the fallback.
        let clip = savedBySession.get(session);
        if (!clip) { const latest = await post("/h3_dasiwa/records", { action: "latest_clip", session }); if (latest && !used.has(latest)) clip = latest; }
        if (!clip) throw new Error(`${where}：続きに使う保存データが作られませんでした。`);
        used.add(clip);
        Object.assign(state.continuity, { source_kind: "checkpoint", source_id: clip });
        commit();
      }
    }
    notify(`完了：${images.length}枚分の動画を生成しました。`);
  } finally { busy = false; }
}

function attach(node) {
  const labels = { image_folder: "画像フォルダ", scene1: "シーン1", scene2: "シーン2", scene3: "シーン3", scene4: "シーン4" };
  for (const [name, label] of Object.entries(labels)) { const w = widget(node, name); if (w) w.label = label; }
  const status = document.createElement("p");
  status.style.cssText = "margin:4px;font-size:12px;white-space:pre-wrap;color:var(--descrip-text,#999)";
  node.h3Status = (text, failed) => { status.textContent = text; status.style.color = failed ? "#f66" : "var(--descrip-text,#999)"; };
  node.addWidget("button", "フォルダの画像で一括生成", null, () => run(node, node.h3Status).catch(error => node.h3Status(error.message, true))).serialize = false;
  node.addDOMWidget("h3_status", "custom", status, { serialize: false, hideOnZoom: false, getMinHeight: () => 40 });
}

app.registerExtension({
  name: "H3SceneBatch.SceneLoop",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () { const result = created?.apply(this, arguments); attach(this); return result; };
  },
});

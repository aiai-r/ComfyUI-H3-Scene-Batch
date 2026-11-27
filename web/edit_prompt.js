import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { DirectorLLM, openLLMSettings } from "./director_dialog.js";
import { SYSTEM_PROMPTS } from "./director_llm.js";

// Reference images + Japanese instruction -> LLM R2V prompt for H3 Image Edit (one still frame).
const TYPE = "H3EditPrompt";
const MAX_IMAGES = 9;
const STILL_RULES = [
  "STILL IMAGE TARGET: the target is one still image (a single frame), not a video. Write exactly one [Shot 1] with no timestamp and no later shots.",
  "Describe the composition, each subject's appearance, position, pose and expression, the environment and the lighting as one static moment. Do not describe motion, camera movement, actions over time, dialogue or sound.",
  "Write N/A for overall_soundscape and non_diegetic_music.",
].join("\n");
const STILL_SUMMARY = "summary:\n[reference generation] A single still image that uses the defined references as instructed.";

const graphNodes = () => (app.rootGraph ?? app.graph)?._nodes ?? [];
const widget = (node, name) => node.widgets?.find(w => w.name === name);

function readImages(node) {
  const names = JSON.parse(widget(node, "images")?.value || "[]");
  if (!Array.isArray(names)) throw new Error("画像の一覧が不正です。画像を入れ直してください。");
  return names;
}

function writeImages(node, names) {
  widget(node, "images").value = JSON.stringify(names);
  node.h3Render?.();
  node.graph?.change();
}

function viewURL(file) {
  const split = file.lastIndexOf("/");
  const query = new URLSearchParams({ filename: file.slice(split + 1), subfolder: file.slice(0, Math.max(0, split)), type: "input" });
  return api.apiURL(`/view?${query}`);
}

async function upload(file) {
  const body = new FormData();
  body.append("image", file);
  const response = await api.fetchApi("/upload/image", { method: "POST", body });
  if (!response.ok) throw new Error(`画像をアップロードできません：${file.name}`);
  const { name, subfolder } = await response.json();
  return subfolder ? `${subfolder}/${name}` : name;
}

async function addFiles(node, files) {
  const images = [...files].filter(file => file.type.startsWith("image/"));
  const names = readImages(node);
  if (names.length + images.length > MAX_IMAGES) throw new Error(`画像は${MAX_IMAGES}枚までです。`);
  for (const file of images) names.push(await upload(file));
  writeImages(node, names);
}

// The DirectorLLM reads its settings from node.properties.h3_llm; this view adds the still-image rules
// to the R2V prompt without changing the saved settings. Image analyses are still saved on the node.
function stillOwner(node) {
  const properties = node.properties;
  const config = properties.h3_llm;
  if (!config) throw new Error("LLM設定がありません。LLM設定入りのworkflowを開いてください。");
  properties.h3_image_analyses ??= {};
  properties.h3_image_analysis_keys ??= {};
  const prompts = config.system_prompts ?? {};
  const still = { ...config, system_prompts: { ...prompts, prompt_r2v: `${prompts.prompt_r2v ?? SYSTEM_PROMPTS.prompt_r2v.text}\n\n${STILL_RULES}` } };
  return { graph: node.graph, properties: new Proxy(properties, { get: (target, key) => key === "h3_llm" ? still : target[key] }) };
}

async function writePrompt(node, notify) {
  const files = readImages(node);
  if (!files.length) throw new Error("画像を1枚以上セットしてください。");
  const instruction = String(widget(node, "instruction")?.value ?? "").trim();
  if (!instruction) throw new Error("日本語指示を入力してください。");
  const scene = { mode: "R2V", assets: files.map((file, slot) => ({ kind: "image", role: "reference", slot, file, enabled: true, note: "" })) };
  const plan = { prompt_prefix: "", shots: [{ id: "cut1", prompt: "", duration_seconds: 1 }] };
  const llm = new DirectorLLM(stillOwner(node), notify);
  node.h3Llm = llm;
  try {
    const drafts = await llm.create(plan, scene, 0, { instruction, story: "", includePrevious: false, sceneStory: "" }, "prompt", () => {});
    const prompt = drafts?.[0]?.prompt;
    if (!prompt?.trim()) throw new Error("LLMのPromptが空です。");
    widget(node, "prompt").value = prompt.replace(/^summary:\n[^\n]*/m, STILL_SUMMARY);
    node.graph?.change();
    app.graph?.setDirtyCanvas(true, true);
  } finally { node.h3Llm = null; }
}

async function createPrompt(node) {
  const notify = (text, failed = false) => node.h3Status?.(text, failed);
  if (node.h3Busy) throw new Error("LLMでPrompt作成中です。終わるまでお待ちください。");
  node.h3Busy = true;
  try {
    await writePrompt(node, notify);
    notify("Promptを作成しました。");
  } finally { node.h3Busy = false; }
}

function patchQueue() {
  if (api.__h3EditPromptPatched) return;
  const original = api.queuePrompt;
  api.queuePrompt = async function (number, data, ...rest) {
    const helpers = graphNodes().filter(n => n.type === TYPE && n.mode === 0 && widget(n, "enabled")?.value);
    if (!helpers.length) return original.apply(this, [number, data, ...rest]);
    for (const node of helpers) {
      try { await createPrompt(node); }
      catch (error) {
        node.h3Status?.(error.message, true);
        // Already in ComfyUI's log: cancel this run quietly instead of raising the error dialog.
        if (error.h3Logged) return {};
        throw error;
      }
    }
    // Rebuild so the queued body carries the prompt just written.
    data = await app.graphToPrompt();
    return original.apply(this, [number, data, ...rest]);
  };
  api.__h3EditPromptPatched = true;
}

function imagePanel(node) {
  const panel = document.createElement("div");
  panel.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:4px;box-sizing:border-box";
  const grid = document.createElement("div");
  grid.style.cssText = "display:grid;grid-template-columns:repeat(3,1fr);gap:6px";
  const picker = document.createElement("input");
  picker.type = "file"; picker.accept = "image/*"; picker.multiple = true; picker.style.display = "none";
  const add = document.createElement("button");
  add.textContent = "画像を追加（ドロップも可）";
  add.onclick = () => picker.click();
  const fail = error => node.h3Status?.(error.message, true);
  picker.onchange = () => { addFiles(node, picker.files).catch(fail).finally(() => { picker.value = ""; }); };
  panel.addEventListener("dragover", event => { event.preventDefault(); event.stopPropagation(); });
  panel.addEventListener("drop", event => {
    event.preventDefault(); event.stopPropagation();
    addFiles(node, event.dataTransfer?.files ?? []).catch(fail);
  });
  panel.append(grid, add, picker);

  const button = (text, title, onclick) => {
    const element = document.createElement("button");
    element.textContent = text; element.title = title; element.style.cssText = "flex:1;padding:0;min-width:0";
    element.onclick = onclick;
    return element;
  };
  node.h3Render = () => {
    const names = readImages(node);
    grid.replaceChildren(...names.map((name, index) => {
      const cell = document.createElement("div");
      cell.style.cssText = "display:flex;flex-direction:column;gap:2px;font-size:11px;min-width:0";
      const label = document.createElement("span");
      label.textContent = `画像${index + 1}`;
      const image = document.createElement("img");
      image.src = viewURL(name); image.title = name;
      image.style.cssText = "width:100%;aspect-ratio:1;object-fit:contain;background:#0006";
      const move = (from, to) => { const next = [...names]; [next[from], next[to]] = [next[to], next[from]]; writeImages(node, next); };
      const tools = document.createElement("div");
      tools.style.cssText = "display:flex;gap:2px";
      tools.append(
        button("←", "前へ", () => index > 0 && move(index, index - 1)),
        button("→", "後ろへ", () => index < names.length - 1 && move(index, index + 1)),
        button("×", "外す", () => writeImages(node, names.filter((_, i) => i !== index))),
      );
      cell.append(label, image, tools);
      return cell;
    }));
    add.disabled = names.length >= MAX_IMAGES;
  };
  return panel;
}

function attach(node) {
  const images = widget(node, "images");
  if (images) { images.hidden = true; images.options = { ...(images.options || {}), hidden: true }; }
  const enabled = widget(node, "enabled");
  if (enabled) enabled.label = "実行時にPrompt作成→生成";
  const instruction = widget(node, "instruction");
  if (instruction) {
    instruction.label = "日本語指示";
    if (instruction.inputEl) instruction.inputEl.placeholder = "例：画像1の男性を、画像2の男性と入れ替える。背景とポーズは画像2のまま。";
  }
  const prompt = widget(node, "prompt");
  if (prompt) { prompt.label = "作成したPrompt"; if (prompt.inputEl) prompt.inputEl.readOnly = true; }

  node.addDOMWidget("h3_images", "custom", imagePanel(node), { serialize: false, hideOnZoom: false,
    getMinHeight: () => 50 + Math.ceil(Math.max(1, readImages(node).length) / 3) * 150 });
  node.addWidget("button", "Prompt作成", null, () => createPrompt(node).catch(error => node.h3Status(error.message, true))).serialize = false;
  node.addWidget("button", "LLM設定", null, () => { try { openLLMSettings(node); } catch (error) { node.h3Status(error.message, true); } }).serialize = false;
  const status = document.createElement("p");
  status.style.cssText = "margin:4px;font-size:12px;white-space:pre-wrap;color:var(--descrip-text,#999)";
  node.addDOMWidget("h3_status", "custom", status, { serialize: false, hideOnZoom: false, getMinHeight: () => 40 });
  node.h3Status = (text, failed) => { status.textContent = text; status.style.color = failed ? "#f66" : "var(--descrip-text,#999)"; };
  node.h3Render();
  const configure = node.onConfigure;
  node.onConfigure = function () { const result = configure?.apply(this, arguments); node.h3Render(); return result; };
  const removed = node.onRemoved;
  node.onRemoved = function () { node.h3Llm?.stop().catch(console.error); return removed?.apply(this, arguments); };
}

app.registerExtension({
  name: "H3SceneBatch.EditPrompt",
  setup() { patchQueue(); },
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== TYPE) return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () { const result = created?.apply(this, arguments); attach(this); return result; };
  },
});

import { api } from "../../scripts/api.js";
import { DirectorLLM } from "./director_dialog.js";

// Shows the saved analysis of each image in the Director, in Picture order, to check, edit or redo it.
function viewUrl(file) {
  const path = file.replaceAll("\\", "/").replace(/ \[(input|output)\]$/, "");
  const split = path.lastIndexOf("/");
  const query = new URLSearchParams({ filename: path.slice(split + 1), subfolder: path.slice(0, Math.max(0, split)),
    type: file.endsWith(" [output]") ? "output" : "input" });
  return `/view?${query}`;
}

let busy = false;
export async function openImageAnalysis(node, scene) {
  const images = scene.assets.filter(a => a.kind === "image");
  if (!images.length) throw new Error("Directorに画像がありません。");
  const llm = new DirectorLLM(node, () => {});
  const records = [];
  for (const asset of images) records.push(await llm.matchImage(asset));

  const dialog = document.createElement("dialog");
  dialog.style.cssText = "width:min(1000px,92vw);max-height:88vh;overflow:auto;background:var(--comfy-menu-bg,#222);color:var(--fg-color,#ddd);padding:20px";
  const title = document.createElement("h3"); title.textContent = "画像解析"; dialog.append(title);
  const help = document.createElement("p");
  help.textContent = "Directorに並んでいる画像を、Promptでの番号順に表示しています。解析結果はそのままsubject_definitionsになります。編集はすぐ反映されます。workflowも保存してください。";
  dialog.append(help);
  const status = document.createElement("p"); status.setAttribute("role", "status");

  images.forEach((asset, index) => {
    const record = records[index];
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:12px;margin:14px 0;padding-top:12px;border-top:1px solid #555";
    const picture = document.createElement("img");
    picture.src = api.apiURL(viewUrl(asset.file)); picture.alt = asset.file;
    picture.style.cssText = "width:180px;height:180px;object-fit:contain;background:#111;flex:none";
    const body = document.createElement("div"); body.style.cssText = "flex:1;min-width:0";
    const name = document.createElement("div");
    name.textContent = `${scene.mode === "R2V" ? `画像${index + 1}` : `${asset.role} frame`}：${asset.file}`;
    const editor = document.createElement("textarea"); editor.rows = 8; editor.value = record.text;
    editor.setAttribute("aria-label", `${asset.file} の解析結果`);
    editor.placeholder = "未解析です。Prompt作成時に解析されます。";
    editor.style.cssText = "display:block;width:100%;box-sizing:border-box;margin:6px 0;resize:vertical";
    editor.oninput = () => { record.text = editor.value; node.graph?.change(); };
    const redo = document.createElement("button"); redo.textContent = record.text.trim() ? "この画像を再解析" : "この画像を解析";
    redo.onclick = async () => {
      if (busy) { status.textContent = "解析中です。終わるまでお待ちください。"; return; }
      busy = true; redo.disabled = true; editor.disabled = true;
      const worker = new DirectorLLM(node, text => { status.textContent = text; });
      node.h3Llm = worker;
      try {
        await worker.analyze(scene, [asset], true);
        editor.value = worker.imageRecord(asset).text; redo.textContent = "この画像を再解析";
        status.textContent = `${asset.file} を再解析しました。workflowも保存してください。`;
      } catch (error) { status.textContent = error.message; }
      finally { busy = false; redo.disabled = false; editor.disabled = false; node.h3Llm = null; }
    };
    body.append(name, editor, redo); row.append(picture, body); dialog.append(row);
  });

  dialog.append(status);
  const close = document.createElement("button"); close.textContent = "閉じる"; close.onclick = () => dialog.close(); dialog.append(close);
  dialog.addEventListener("close", () => dialog.remove(), { once: true }); document.body.append(dialog); dialog.showModal();
}

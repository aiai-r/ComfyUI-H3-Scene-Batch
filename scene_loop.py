import shutil
from pathlib import Path

import folder_paths
from aiohttp import web
from server import PromptServer

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


class H3SceneLoop:
    """Runs MiniMaxH3 Director once per image in a folder, extending each take scene by scene.

    The browser drives the loop; the node itself has no outputs and never runs on the server.
    """

    @classmethod
    def INPUT_TYPES(cls):
        scene = lambda n: ("STRING", {"default": "", "multiline": True, "tooltip": f"シーン{n}の日本語指示。{{寝る|立つ}}のように書くと画像ごとにどれか1つを選びます。"})
        return {"required": {
            "image_folder": ("STRING", {"default": "", "tooltip": "画像フォルダの絶対パス。中の画像を名前順に1枚ずつ使います。"}),
            "scene1": scene(1),
            "scene2": scene(2),
            "scene3": scene(3),
            "scene4": scene(4),
        }}

    RETURN_TYPES = ()
    FUNCTION = "noop"
    CATEGORY = "H3 Scene Batch"

    def noop(self, image_folder, scene1, scene2, scene3, scene4):
        return ()


def _folder(value):
    path = Path(str(value or "").strip().strip('"'))
    if not str(path) or not path.is_absolute():
        raise ValueError("画像フォルダは絶対パスで指定してください。")
    if not path.is_dir():
        raise ValueError(f"画像フォルダが見つかりません：{path}")
    return path


@PromptServer.instance.routes.post("/h3_scene_loop/images")
async def list_images(request):
    try:
        body = await request.json()
        folder = _folder(body.get("folder"))
        names = sorted(p.name for p in folder.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS)
        return web.json_response({"images": names})
    except Exception as error:
        return web.json_response({"error": str(error)}, status=400)


# Copies one folder image into ComfyUI's input folder so the Director can use it.
@PromptServer.instance.routes.post("/h3_scene_loop/stage")
async def stage_image(request):
    try:
        body = await request.json()
        folder = _folder(body.get("folder"))
        name = str(body.get("name") or "")
        source = folder / name
        if Path(name).name != name or not source.is_file() or source.suffix.lower() not in IMAGE_EXTENSIONS:
            raise ValueError(f"画像が見つかりません：{name}")
        target_dir = Path(folder_paths.get_input_directory()) / "h3_scene_loop"
        target_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target_dir / name)
        return web.json_response({"value": f"h3_scene_loop/{name}"})
    except Exception as error:
        return web.json_response({"error": str(error)}, status=400)

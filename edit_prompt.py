import json

import nodes

MAX_IMAGES = 9


def image_names(images):
    names = json.loads(images or "[]")
    if not isinstance(names, list) or not all(isinstance(name, str) and name for name in names):
        raise ValueError("画像の一覧が不正です。画像を入れ直してください。")
    if len(names) > MAX_IMAGES:
        raise ValueError(f"画像は{MAX_IMAGES}枚までです。")
    return names


class H3EditPrompt:
    """Reference images and a Japanese instruction for H3 Image Edit.

    The browser asks the LLM for the R2V prompt and writes it into the prompt
    widget before queueing; on the server the node only loads the images.
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "images": ("STRING", {"default": "[]", "tooltip": "セットした画像の一覧（画面の画像欄で操作します）。"}),
            "instruction": ("STRING", {"default": "", "multiline": True, "tooltip": "作りたい画像の日本語指示。画像1〜画像9は並べた順の番号です。"}),
            "prompt": ("STRING", {"default": "", "multiline": True, "tooltip": "LLMが作ったPrompt。Image Editの指示に渡します。"}),
            "enabled": ("BOOLEAN", {"default": True, "tooltip": "ONなら実行のたびにLLMでPromptを作り直してから生成します。"}),
        }}

    RETURN_TYPES = ("STRING",) + ("IMAGE",) * MAX_IMAGES
    RETURN_NAMES = ("prompt",) + tuple(f"picture_{index}" for index in range(1, MAX_IMAGES + 1))
    FUNCTION = "load"
    CATEGORY = "H3 Scene Batch"

    @classmethod
    def IS_CHANGED(cls, images, instruction, prompt, enabled):
        return [nodes.LoadImage.IS_CHANGED(name) for name in image_names(images)]

    def load(self, images, instruction, prompt, enabled):
        names = image_names(images)
        if not names:
            raise ValueError("画像を1枚以上セットしてください。")
        if not prompt.strip():
            raise ValueError("Promptが空です。「Prompt作成」を押すか、実行時に作成をONにしてください。")
        loaded = [nodes.LoadImage().load_image(name)[0] for name in names]
        return (prompt, *loaded, *[None] * (MAX_IMAGES - len(loaded)))

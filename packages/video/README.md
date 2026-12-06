# @local/dsh-video

Out-of-tree video tools for DeepSeek Harness. The package contains no project media, course specifications, deployment files, model weights, or user credentials.

## Tools

- video context and asset checks
- quality-gate and observation-registry adapter
- FFmpeg frame extraction, boards, crops, diffs, and safe-zone checks
- catalog search and edit-decision-list checks
- optional media adapters for CUDA-backed matte generation and a locally configured composite script

Media adapters never upload files. Configure output directories locally; keep source media roots protected and do not point outputs at source data.

## Configuration

See the profile values example at ../../profiles/video/tool-config.example.yml. Set paths only in a local profile or environment, not in committed files. Supported environment defaults include DSH_VIDEO_BRAIN_ROOT, DSH_VIDEO_SCHEMAS_ROOT, DSH_VIDEO_MEDIA_ROOT, DSH_VIDEO_CATALOG_PATH, DSH_VIDEO_FFMPEG, DSH_VIDEO_FFPROBE, DSH_VIDEO_FONT_FILE, DSH_VIDEO_RVM_PYTHON, DSH_VIDEO_OUT_ROOT, DSH_VIDEO_COMPOSITE_SCRIPT, and DSH_VIDEO_PYTHON.

media.matte needs a local Python environment, CUDA-enabled ONNX Runtime, and weights supplied by the operator. media.composite needs a locally supplied script. Neither the runtime environment nor weights/scripts are included here.

## Tests

Run npm test from this directory. Tests use synthetic fixtures and temporary directories; they do not require private project files or source media. Hardware/device integration tests are kept outside this export.

## Installing

From the repository root, run dsh plugin --profile <profile> add ./packages/video, then configure the tool through a local profile patch. Back up the profile before changing an existing installation.

Do not store OAuth/API credentials in this package or profile patch. Keep them in the DSH credential store outside Git.

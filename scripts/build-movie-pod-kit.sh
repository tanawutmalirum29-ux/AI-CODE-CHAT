#!/usr/bin/env bash
# Publish a portable copy of the committed installer before a release on GitHub.
set -Eeuo pipefail
umask 077
dir="$(cd "$(dirname "$0")/.." && pwd -P)"
dest="$(realpath -m "${1:-Movie-RunPod.zip}")"
[[ ! -e "$dest" && "$dest" == *.zip ]] || { echo "เลือกไฟล์ .zip ใหม่" >&2; exit 2; }
tmp="$(mktemp -d "$(dirname "$dest")/.movie-kit.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
mkdir Movie-RunPod
cd Movie-RunPod
# Two commits preserve the upgrade path from the preceding checkout on a Pod.
# A shallow clone copies only committed files. Exclude local remotes and hooks.
git clone --quiet --no-local --depth 2 --single-branch --no-tags --bare "$dir" source.git
git --git-dir=source.git branch -M main
git --git-dir=source.git remote remove origin
rm -rf -- source.git/hooks
git --git-dir=source.git show HEAD:runpod/install.sh >install.sh
git --git-dir=source.git show HEAD:docs/studio/MOVIE_STUDIO_TH.md >README.md
cat >movie.sh <<'BASH'
#!/usr/bin/env bash
set -Eeuo pipefail
here="$(cd "$(dirname "$0")" && pwd -P)"
[[ -s "$here/source.git/HEAD" && -f "$here/install.sh" && $# == 1 ]] || exit 2
case "$1" in
  image) unset AICC_REMOVE; profile=movie-image ;;
  video)
    echo "ตรวจและสำรองภาพครบทุกช็อตก่อนใช้ คำสั่งนี้ลบน้ำหนักทิวาและไฟล์ดาวน์โหลดค้างบน Pod"
    export AICC_REMOVE=movie-image
    profile=movie-video ;;
  *) echo "ใช้ bash movie.sh image หรือ bash movie.sh video" >&2; exit 2 ;;
esac
# Use the included repository for the app only. Model and ComfyUI downloads
# still use their pinned upstream sources. Never alter global Git settings.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$here/source.git.insteadOf"
export GIT_CONFIG_VALUE_0=https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT.git
export AICC_REF=main
exec bash "$here/install.sh" --qr --local "$profile"
BASH
chmod +x movie.sh
cd ..
zip -qr "$dest" Movie-RunPod
unzip -tq "$dest"

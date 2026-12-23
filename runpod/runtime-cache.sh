# Runtime archives are optional accelerators. The existing installers still
# validate the local runtime and handle a cache miss.
AICC_CACHE_HOME="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
runtime_restore() {
  local component="$1" dir="$2" recipe="$3" kind="${4:-tree}" interpreter="${5:-python3}"
  "$interpreter" "$AICC_CACHE_HOME/runtime_cache.py" restore "$component" "${dir#"$AICC_LOCAL_ROOT"/}" "$recipe" "$kind"
}
runtime_save() {
  local component="$1" dir="$2" recipe="$3" kind="${4:-tree}" interpreter="${5:-python3}"
  "$interpreter" "$AICC_CACHE_HOME/runtime_cache.py" save "$component" "${dir#"$AICC_LOCAL_ROOT"/}" "$recipe" "$kind" ||
    echo "[runtime] cache publish failed ($component); local runtime retained" >&2
}

#!/usr/bin/env bash
# PORTABLE (see ../../PORTABLE.md): offline, CMake-free build of the vendored
# Mbed TLS 3.6.4 sources with clang. Reuses the upstream library and the
# existing tailrtc minimal config + Apple ALT headers unchanged (no crypto
# algorithm changes). Usage:
#   build_mbedtls_min.sh <absolute-install-prefix> <absolute-work-dir>
# Requires: clang (Xcode CLT), tar/bzip2, python3 (parallel compile driver).
set -euo pipefail
if [[ $# -ne 2 || "$1" != /* || "$2" != /* ]]; then
  echo "usage: $0 <absolute-install-prefix> <absolute-work-dir>" >&2; exit 2
fi
INSTALL_DIR="$1"; WORK_DIR="$2"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TAILRTC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_FILE="$TAILRTC_DIR/third_party/mbedtls_tailrtc_config.h"
APPLE_ALT_DIR="$TAILRTC_DIR/third_party/apple_alt"
MBEDTLS_VERSION="3.6.4"
TARBALL="$TAILRTC_DIR/vendor/mbedtls-${MBEDTLS_VERSION}.tar.bz2"
MBEDTLS_SHA256="ec35b18a6c593cf98c3e30db8b98ff93e8940a8c4e690e66b41dfc011d678110"
[[ -f "$TARBALL" ]] || { echo "missing vendored tarball: $TARBALL" >&2; exit 1; }
ACTUAL="$(shasum -a 256 "$TARBALL" | awk '{print $1}')"
[[ "$ACTUAL" == "$MBEDTLS_SHA256" ]] || { echo "vendor tarball SHA256 mismatch: got $ACTUAL want $MBEDTLS_SHA256" >&2; exit 1; }
SRC_PARENT="$WORK_DIR/mbedtls-src"; SRC_DIR="$SRC_PARENT/mbedtls-${MBEDTLS_VERSION}"
OBJ_DIR="$WORK_DIR/mbedtls-obj"
[[ ! -e "$SRC_PARENT" && ! -e "$OBJ_DIR" && ! -e "$INSTALL_DIR" ]] || { echo 'Use an empty workspace.' >&2; exit 2; }
mkdir -p "$SRC_PARENT" "$OBJ_DIR" "$INSTALL_DIR/lib" "$INSTALL_DIR/include"
tar -xjf "$TARBALL" -C "$SRC_PARENT"
cp "$CONFIG_FILE" "$SRC_DIR/include/mbedtls/mbedtls_config.h"
cp "$APPLE_ALT_DIR"/*.h "$SRC_DIR/include/mbedtls/"
export MBEDTLS_SRC_DIR="$SRC_DIR" MBEDTLS_OBJ_DIR="$OBJ_DIR" MBEDTLS_WORK_DIR="$WORK_DIR"
python3 - <<'PYEOF'
import concurrent.futures, os, pathlib, subprocess, sys
src = pathlib.Path(os.environ["MBEDTLS_SRC_DIR"]); obj = pathlib.Path(os.environ["MBEDTLS_OBJ_DIR"]); work = os.environ["MBEDTLS_WORK_DIR"]
files = sorted(src.glob("library/*.c"))
def one(f):
    cmd = ["clang","-target","arm64-apple-macosx13.0","-Oz","-DNDEBUG",
           "-ffunction-sections","-fdata-sections","-fno-unwind-tables",
           "-fno-asynchronous-unwind-tables","-fvisibility=hidden",
           f"-ffile-prefix-map={work}=/build", f"-I{src}/include", f"-I{src}/library",
           "-c", str(f), "-o", str(obj/(f.stem+".o"))]
    r = subprocess.run(cmd, capture_output=True, text=True)
    return f.name, r.returncode, r.stderr
with concurrent.futures.ThreadPoolExecutor(8) as ex:
    for name, rc, err in ex.map(one, files):
        if rc != 0:
            print(f"clang failed: {name}\n{err}", file=sys.stderr); sys.exit(1)
PYEOF
cp -R "$SRC_DIR/include/." "$INSTALL_DIR/include/"
CRYPTO="aes aesni aesce aria asn1parse asn1write base64 bignum bignum_core bignum_mod bignum_mod_raw block_cipher camellia ccm chacha20 chachapoly cipher cipher_wrap cmac constant_time ctr_drbg des dhm ecdh ecdsa ecjpake ecp ecp_curves ecp_curves_new entropy entropy_poll error gcm hkdf hmac_drbg lmots lms md md5 memory_buffer_alloc nist_kw oid padlock pem pk pk_ecc pk_wrap pkcs12 pkcs5 pkparse pkwrite platform platform_util poly1305 psa_crypto psa_crypto_aead psa_crypto_cipher psa_crypto_client psa_crypto_driver_wrappers_no_static psa_crypto_ecp psa_crypto_ffdh psa_crypto_hash psa_crypto_mac psa_crypto_pake psa_crypto_rsa psa_crypto_se psa_crypto_slot_management psa_crypto_storage psa_its_file psa_util ripemd160 rsa rsa_alt_helpers sha1 sha256 sha512 sha3 threading timing version version_features"
X509="x509 x509_create x509_crl x509_crt x509_csr x509write x509write_crt x509write_csr pkcs7"
SSL="debug mps_reader mps_trace net_sockets ssl_cache ssl_ciphersuites ssl_client ssl_cookie ssl_debug_helpers_generated ssl_msg ssl_ticket ssl_tls ssl_tls12_client ssl_tls12_server ssl_tls13_keys ssl_tls13_client ssl_tls13_server ssl_tls13_generic"
archive() { local out="$1"; shift; local objs=(); local n; for n in "$@"; do [[ -f "$OBJ_DIR/$n.o" ]] && objs+=("$OBJ_DIR/$n.o"); done; ar rcs "$out" "${objs[@]}"; }
archive "$INSTALL_DIR/lib/libmbedcrypto.a" $CRYPTO
archive "$INSTALL_DIR/lib/libmbedx509.a" $X509
archive "$INSTALL_DIR/lib/libmbedtls.a" $SSL
ls -lh "$INSTALL_DIR/lib/"

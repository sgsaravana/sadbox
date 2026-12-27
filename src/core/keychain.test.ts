import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { keychainGet, keychainSet } from "./keychain";

const dir = mkdtempSync(join(tmpdir(), "sadbox-keychain-"));
const store = join(dir, "store.tsv");
const argsLog = join(dir, "security-args.log");
process.env.FAKE_KEYCHAIN_STORE = store;
process.env.FAKE_KEYCHAIN_ARGS = argsLog;

const fake = join(dir, "security");
writeFileSync(fake, `#!/bin/sh
store="\${FAKE_KEYCHAIN_STORE:-}"
if [ -n "\${FAKE_KEYCHAIN_ARGS:-}" ]; then printf '%s\\n' "$*" >> "$FAKE_KEYCHAIN_ARGS"; fi
if [ "$1" = "-i" ]; then
  IFS= read -r cmd || exit 2
  eval "set -- $cmd"
fi
case "$1" in
find-generic-password)
  shift
  account=""; service=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -a) account="$2"; shift 2;;
      -s) service="$2"; shift 2;;
      *) shift;;
    esac
  done
  if [ -n "$store" ] && [ -f "$store" ]; then
    value=$(awk -F '\\t' -v s="$service" -v a="$account" '$1==s && $2==a {print $3; exit}' "$store")
    if [ -n "$value" ]; then printf '%s\\n' "$value"; exit 0; fi
  fi
  echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2
  exit 44
  ;;
add-generic-password)
  shift
  account=""; service=""; value=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -a) account="$2"; shift 2;;
      -s) service="$2"; shift 2;;
      -w) value="$2"; shift 2;;
      -U) shift;;
      *) shift;;
    esac
  done
  tmp="$store.tmp.$$"
  if [ -f "$store" ]; then awk -F '\\t' -v s="$service" -v a="$account" '!($1==s && $2==a)' "$store" > "$tmp"; else : > "$tmp"; fi
  printf '%s\\t%s\\t%s\\n' "$service" "$account" "$value" >> "$tmp"
  mv "$tmp" "$store"
  exit 0
  ;;
esac
exit 2
`);
chmodSync(fake, 0o755);

const failing = join(dir, "security-fail");
writeFileSync(failing, "#!/bin/sh\necho 'keychain is locked' >&2\nexit 36\n");
chmodSync(failing, 0o755);

afterAll(() => {
  delete process.env.FAKE_KEYCHAIN_STORE;
  delete process.env.FAKE_KEYCHAIN_ARGS;
  rmSync(dir, { recursive: true, force: true });
});

describe("macOS Keychain wrapper", () => {
  test("missing item returns null", () => {
    expect(keychainGet("svc", "missing", fake)).toBeNull();
  });

  test("set, get, and update an item", () => {
    keychainSet("svc", "acct", "first-value", fake);
    expect(keychainGet("svc", "acct", fake)).toBe("first-value");
    keychainSet("svc", "acct", "second-value", fake);
    expect(keychainGet("svc", "acct", fake)).toBe("second-value");
  });

  test("the secret is sent on stdin, not in process arguments", () => {
    keychainSet("svc", "acct", "super-secret-value", fake);
    const logged = readFileSync(argsLog, "utf8");
    expect(logged).not.toContain("super-secret-value");
    expect(logged.split("\n")).toContain("-i");
    expect(keychainGet("svc", "acct", fake)).toBe("super-secret-value");
  });

  test("command failures are reported, not treated as missing", () => {
    expect(() => keychainGet("svc", "acct", failing)).toThrow(/lookup failed.*locked/);
    expect(() => keychainSet("svc", "acct", "value", failing)).toThrow(/update failed.*locked/);
  });
});

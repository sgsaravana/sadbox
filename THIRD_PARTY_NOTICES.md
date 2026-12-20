# Third-party notices

sadbox is released under the [MITNC-1.0 licence](LICENSE). That licence covers
sadbox's own code only. The components below are separate works, by other
authors, under their own licences; nothing here relicences them, and the
MITNC-1.0 licence's warranty and liability disclaimer does not change their terms.

This list is a summary, not the full licence texts. Each project's repository or
package carries the authoritative text. Bundled versions change with each
release and with `sadbox setup`; check the component's own files where a version
is pinned.

## In the sadbox binary and web UI

| Component | Licence | Used for |
|---|---|---|
| [Bun](https://github.com/oven-sh/bun) | MIT (the runtime also embeds JavaScriptCore, LGPL-2.0) | The supervisor's runtime, embedded in the compiled binary |
| [xterm.js](https://github.com/xtermjs/xterm.js) and `@xterm/addon-fit` | MIT | The browser terminal |
| [Ace](https://github.com/ajaxorg/ace) | BSD-3-Clause | The browser editor |

## Fetched or built by `sadbox setup`

| Component | Licence | Used for |
|---|---|---|
| [Cloud Hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor) | Apache-2.0 OR BSD-3-Clause | Project VMs on Linux (KVM) |
| [Cloud Hypervisor's Linux kernel](https://github.com/cloud-hypervisor/linux) | GPL-2.0 | The guest kernel for Linux project VMs |
| [vfkit](https://github.com/crc-org/vfkit) | Apache-2.0 | Project VMs on Intel Macs (Virtualization.framework) |
| [Apple `container`](https://github.com/apple/container) | Apache-2.0 | Project VMs on Apple silicon |
| [virtiofsd](https://gitlab.com/virtio-fs/virtiofsd) | Apache-2.0 AND BSD-3-Clause | Agent history shared from the host (Linux) |
| [Docker](https://github.com/docker/cli) (CLI, BuildKit, daemon) | Apache-2.0 | Building the guest kernel and the VM image |
| [OpenSSL](https://github.com/openssl/openssl) | Apache-2.0 | The egress proxy's CA and certificates |

## In the guest image

The base image is built from Debian and installed with Debian packages. Debian
is a collection of free-software works under many licences (GPL, LGPL, BSD,
Apache-2.0, MIT and others); the image's `/usr/share/doc/*/copyright` files list
each package's terms. The image also carries:

| Component | Licence | Used for |
|---|---|---|
| [Debian](https://www.debian.org/legal/licenses/) and its packages | Mixed free-software licences | The guest OS |
| [git](https://github.com/git/git) | GPL-2.0 | Version control in the VM |
| [Vim](https://www.vim.org/) | Vim licence (GPL-2.0-compatible, charitable software) | `vim`/`vi` in the VM |
| [Node.js](https://github.com/nodejs/node) (through nvm) | MIT (with bundled components under their own licences) | Runtime for the agents |
| [Bun](https://github.com/oven-sh/bun) | MIT | Runtime for the agents and `sadbox-vault` |
| [ripgrep](https://github.com/BurntSushi/ripgrep) | Unlicense OR MIT | Search |
| [jq](https://github.com/jqlang/jq) | MIT | JSON in the guest tools |
| [tmux](https://github.com/tmux/tmux) | ISC | The VM's terminal sessions |
| [Claude Code](https://www.anthropic.com/legal/commercial-terms) | Proprietary (Anthropic terms) | An AI agent you can run in a VM |
| [omp](https://github.com/can1357/oh-my-pi) | MIT | An AI agent you can run in a VM |
| [opencode](https://github.com/anomalyco/opencode) | MIT | An AI agent you can run in a VM |
| [Blender](https://www.blender.org/about/license/) | GNU GPL | Optional headless app (`sadbox` adds it on request) |
| [Docker](https://github.com/moby/moby) | Apache-2.0 | Optional app inside project VMs (`sadbox` adds it on request) |

The AI agents are not part of sadbox and are not covered by its licence or
disclaimer: your use of them, their providers' terms and their output are
between you and them.

## Notices in binary distributions

Every GitHub release attaches `LICENSE` (this project's MITNC-1.0 licence) and
`THIRD_PARTY_NOTICES.md` beside the binaries. The Docker image carries both under
`/usr/share/doc/sadbox/`. `sadbox license` prints the MITNC-1.0 licence from the
binary.

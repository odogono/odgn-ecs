# CI

Ordinary CI runs on Woodpecker, on the same agents as Hero World's and odgn-talk's. GitHub Actions only rehearses and publishes releases ([`docs/release.md`](../../docs/release.md)).

| Pipeline                                                 | What it runs                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`conventions.yaml`](../../.woodpecker/conventions.yaml) | The PR title and its changelog fragment ([commits.md](../../docs/agents/commits.md)). It reruns when the PR's title, body or base branch is edited. [`woodpecker.ts`](../commits/woodpecker.ts) reads the PR from GitHub, since Woodpecker's events lack its body.                     |
| [`check.yaml`](../../.woodpecker/check.yaml)             | `bun run check`: lint, format, types and the Bun tests, with the corpus runners. `check:elixir` is skipped here, since `elixir.yaml` runs the Mix projects. Then `check:northtalk`, which asks npm and GitHub.                                                                         |
| [`elixir.yaml`](../../.woodpecker/elixir.yaml)           | Each Mix project as a parallel step, with Mix alone: deps, format, a warnings-as-errors compile and the tests, with the corpus runners                                                                                                                                                 |
| [`browser.yaml`](../../.woodpecker/browser.yaml)         | Arcade in Chromium, `check:interchange` (World files between TypeScript, on Bun and in a Chromium Worker, and Elixir), `check:conformance` (generated Store-op cases across TypeScript and Elixir backends) and `check:packages` (the packed npm packages, used outside the workspace) |

A runner that finds no cases, or a check whose runtime is missing, fails. Nothing is skipped silently: `check.yaml` sets `CHECK_ELIXIR_SKIP=1` on purpose, and `elixir.yaml` runs what it skips.

## The image

Every step runs in `odgn-ecs-ci:<date>`, built from [`Dockerfile`](Dockerfile). It holds:

- Bun and Node, with npm;
- Elixir 1.20 on OTP 28, with Hex and Rebar;
- Git and OpenSSL;
- Playwright's Chromium.

The agents only use local images, and a pipeline may run on either Linux agent: taito's, which is amd64, or almere's Colima VM, which is arm64. So build the image on both:

```sh
scp tools/ci/Dockerfile taito:/tmp/odgn-ecs-ci/
ssh taito docker build -t odgn-ecs-ci:<date> /tmp/odgn-ecs-ci

scp tools/ci/Dockerfile almere:/tmp/odgn-ecs-ci/
ssh almere /opt/homebrew/bin/docker --context colima-woodpecker \
  build -t odgn-ecs-ci:<date> /tmp/odgn-ecs-ci
```

Then set the new tag in each `.woodpecker/*.yaml`. Keep Bun and Playwright in step with `bun.lock`, and Elixir and OTP with the Mix projects and [`.github/actions/setup`](../../.github/actions/setup/action.yml).

To run a pipeline's commands in the image on your machine, run them on a clean copy of a commit:

```sh
git archive HEAD | (mkdir -p /tmp/src && tar -x -C /tmp/src)
docker run --rm -v /tmp/src:/src:ro odgn-ecs-ci:2026-12-14 sh -c \
  'cp -r /src /work && cd /work && bun install --frozen-lockfile && bun run check'
```

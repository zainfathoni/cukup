# Cukup

Cukup helps its owner understand time spent on AI-assisted work without collecting prompts or source code. It is not a productivity score.

**Cukup is open source.** It supports Amp only and one owner per installation. Zain has verified self-hosting only on his own installation. Other harnesses, a stable SDK, and multi-user support are paused indefinitely. Experimental code is not a support promise. See the [roadmap](ROADMAP.md).

Try the [public demo](https://demo.cukup.dev/) with 90 days of dummy data. It needs no sign-in and has no connection to a live account. See the [demo setup](docs/dashboard-service.md#how-does-the-public-demo-stay-separate).

## Who owns this project?

Zain Fathoni owns product, privacy, and production decisions. This repository is the development source. The Amp Global User Plugins repository is a publication target, not a second development source.

[Fleet](https://github.com/zainfathoni/fleet/issues/30) coordinates machine rollout and operations. Cukup issues own product work. See the [ownership decision](docs/adr/0001-repository-ownership.md).

The initial six plugin files came from an uncommitted `work-hours/` prototype in the Amp User Plugins checkout. Development moved here before publication.

## What must readers know beyond the code?

- [Product vision](docs/product/vision.md): purpose, limits, and intended users.
- [Domain language](CONTEXT.md): what the terms mean, not how code implements them.
- [Decisions](docs/adr/0007-generic-harness-evidence-boundary.md): why future measurements must stay separate from historical totals.
- [Contribution rules](CONTRIBUTING.md): review requirements and authority limits.
- [Self-hosting](docs/self-hosting.md): install Cukup for one owner from source.
- [Amp plugin releases](docs/plugin-releases.md): verify and install a versioned owner or contributor bundle.
- [Operations](docs/service-operations.md): release, backup, and recovery procedures.
- [Production deployment](docs/production-deployment.md): infrastructure and access requirements.

## How can you control routine threads?

Normal threads count turns plus fifteen minutes of grace. Thread settings apply to manual and automatic turns, including linked historical reports. They do not change Work/Play classification or raw turn records.

Ask the agent, for example: “Exclude this thread from Cukup”, “Count this thread without grace”, or “Restore normal counting for this thread”. You can supply another Amp thread ID or URL. The agent uses `work_hours_thread_counting` and asks for your approval before saving a change.

To choose without asking the agent, open the Amp command palette and select **cukup: Thread counting**. Choose this thread or enter another thread ID or URL, then choose **Normal**, **No grace**, or **Excluded** and approve the change.

Use a separate thread for an unattended routine if manual work must count differently. Cukup does not detect scheduled runs automatically. Old sessions need the updated plugin on their original installation to sync thread links. The service applies settings across installations; offline fallback can use an older cached setting. Service deployment and plugin publication are required before these controls are available.

## What does local development not provide?

Local checks do not require production access or authorize deployment. Amp supplies the runtime for published plugins; a separate Bun installation is development tooling only.

Contributions use the [MIT License](LICENSE).

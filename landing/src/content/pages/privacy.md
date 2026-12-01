---
title: "Privacy & security"
description: "How Sightlines stores your work, handles Dropbox sharing and anonymous analytics, and accepts security reports."
lede: "Your projects are saved in your browser. Dropbox sync and sharing are optional, and Sightlines does not keep a server-side copy of your work."
updated: 2026-11-30
---

## Your projects

Room layouts, wall elevations, artwork details, and images are saved on your device. There are no Sightlines accounts or central project database.

Clearing your browser’s stored website data erases projects saved there. Export project files to keep backups or move work between devices, or turn on Dropbox sync for a project to keep it in your Dropbox and open it on your other devices.

## Dropbox sync and sharing

If you connect Dropbox, nothing is uploaded until you turn on sync for a project or create a share link. A synced project, its dated backups and its images travel directly from your browser to a dedicated Sightlines folder in your Dropbox account. Sightlines can access only that app folder. You can revoke access in Dropbox at any time. If you do not connect Dropbox, nothing is sent to it.

Creating a share link saves a separate snapshot in your Dropbox folder and creates a public file link. Anyone with the Sightlines link can retrieve that snapshot until you remove the file or its shared link in Dropbox. Downloads pass through a Sightlines relay on Cloudflare, which does not store or cache the project. Recipients can save an independent local copy; later edits do not sync.

## Information we collect

Sightlines does not ask for your name or email. We do not use advertising, cross-site tracking, tracking cookies, session recording, or personal analytics profiles, and we do not sell data.

The application sends anonymous usage information only if you allow it when first asked. Declining does not limit any feature. If enabled, reporting consists of:

- **Cloudflare Web Analytics:** visits, broad browser and device categories, and page performance.
- **Product events:** a fixed set of aggregate milestones, such as opening the app, creating a project, importing artwork, opening a view, exporting a PDF, importing a project, or connecting Dropbox.

These reports never include artwork details or images, filenames, room or project names, exported files, Dropbox contents or tokens, keystrokes, or session recordings. They contain no persistent analytics or advertising identifier.

You can turn **Anonymous usage analytics** off at any time under **Settings → Storage & data**. The setting is stored in your browser so the app can honor it on that device. Crash reporting is not active.

The informational website at sightlines.art uses cookie-free Cloudflare Web Analytics to measure aggregate visits and page performance. It does not fingerprint you or follow you across sites. The app at app.sightlines.art is a separate site, and its reporting stays off unless you allow it.

## Service providers and retention

Cloudflare delivers and protects both sites and therefore processes ordinary request information, such as IP addresses, as part of operating its global network. Cloudflare also processes the anonymous analytics described above on our behalf. Web Analytics keeps the underlying visit records for seven days before keeping only aggregate results; six months of results are available in its dashboard.

Product events are retained in Cloudflare Workers Analytics Engine for three months. Sightlines does not write IP addresses, user agents, referrers, or project content into that dataset. Dropbox processes synced projects and shared snapshots only when you choose those features, under your Dropbox account and settings. Cloudflare transiently processes shared-snapshot downloads but Sightlines does not store them.

## Your choices and rights

Turning off in-app analytics stops future reporting but cannot recall reports already sent. Cloudflare’s limited delivery and security processing is necessary to operate the sites.

Depending on where you live, you may have rights to access, correct, delete, restrict, object to, or receive personal data, and to complain to a data-protection authority. Because Sightlines has no accounts or persistent analytics identifier, we may be unable to connect aggregate records to a particular person; we will honor requests wherever the relevant data can be identified.

Cloudflare's global network may process infrastructure and analytics information outside your country. Applicable provider terms and legally required transfer safeguards govern that processing.

## Security

Both sites are pre-built applications delivered over HTTPS, with HTTP Strict Transport Security. Content Security Policies restrict scripts and network connections. Browser protections prevent framing, limit referrer information and permissions, and block content-type sniffing.

These controls reduce risk, but no software can be guaranteed free of vulnerabilities.

To report a vulnerability privately, use the current contact information at [/.well-known/security.txt](/.well-known/security.txt). Please allow reasonable time for investigation and a fix before public disclosure. We welcome good-faith research and will credit reporters who want credit.

## Questions and changes

Sightlines is operated out of the United States. For privacy questions or requests, email [hello@sightlines.art](mailto:hello@sightlines.art).

This policy will be updated before any material change to how Sightlines handles data, including accounts, hosted storage, or collaboration.

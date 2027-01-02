# Code signing

The build produces an unsigned installer by default. That is deliberate: signing
needs a certificate only the publisher can obtain, and a private key must never be
committed.

**Why it matters.** Without a signature, Windows SmartScreen shows *"Windows protected
your PC"* and requires *More info → Run anyway*. Users are right to be suspicious of
that dialog. A signature makes an installer verify its publisher and makes it
tamper-evident.

## Read this first: PFX-file signing no longer works for new certificates

Until mid-2023, the usual recipe was to buy an OV certificate, receive a `.pfx`, and
point `CSC_LINK` at it. Since the CA/Browser Forum's *Baseline Requirements for the
Issuance and Management of Publicly-Trusted Code Signing Certificates* took effect,
the private key for a publicly-trusted OV or EV code-signing certificate must be
generated and held in FIPS 140-2 Level 2+ hardware — a USB token or a cloud HSM. CAs
no longer hand out exportable key files for new issuances.

So the `CSC_LINK`-to-a-PFX recipe in this document's history is only valid for:

- a certificate issued **before** that change that you still hold, or
- a **self-signed** certificate for internal testing (never trusted by anyone else).

Everything else has to go through one of the three routes below. All of them sign
with a key that never exists as a file on the build machine.

## The three routes

| Route | Cost | Key held by | Good fit when |
|---|---|---|---|
| **SignPath.io** (OSS programme) | free for qualifying open-source projects | SignPath's HSM | the repo is public and the build runs in CI |
| **Cloud-signing CA** (Certum, SSL.com, …) | paid, often discounted for OSS | the CA's HSM, via a signing client | you want a conventional OV certificate you control |
| **Azure Trusted Signing** | subscription | Microsoft's HSM, via API | you are already on Azure and meet its identity-validation requirements |

Amounts and eligibility change, and these are not stated here as current fact —
check each provider's pricing and eligibility page before committing. What does not
change is the shape: the key lives in an HSM, and the build authenticates to it.

### Route 1 — SignPath.io, free for open source

SignPath signs the **already-built artifact** in a post-processing step, so electron-builder
needs no signing configuration at all. The repository side is prepared:

- `README.md` carries the required **Code signing policy** section with roles and the
  link to `docs/PRIVACY.md`.
- `.signpath/artifact-configuration.xml` signs the NSIS installer and the portable
  executable inside the workflow artifact archive and restricts their PE metadata
  (`ProductName` / `ProductVersion` / `FileVersion` / `CompanyName`) to this build.
- `.github/workflows/release.yml` uploads the two unsigned executables with
  `actions/upload-artifact`, submits them to SignPath, copies the signed executables
  back into `release/`, and then runs the signature check (`--require-when-configured`
  treats a configured `SIGNPATH_ORGANIZATION_ID` as requiring `Valid`). The steps are
  skipped while `SIGNPATH_ORGANIZATION_ID` is unset, so an unapproved fork still builds.

To turn it on after the application is approved:

1. Apply at <https://signpath.org/apply> with the repository URL, license (Apache-2.0),
   release page and description. The maintainer needs MFA on GitHub and SignPath.
2. In SignPath, link the *GitHub.com* trusted build system, create the project (slug
   `looma-desk`), a signing policy (`release-signing`) and an artifact configuration
   (`release-executables`) using the XML above; upload one unsigned artifact to verify
   the metadata restrictions pass.
3. Add repository **variable** `SIGNPATH_ORGANIZATION_ID` (and optionally
   `SIGNPATH_PROJECT_SLUG`, `SIGNPATH_SIGNING_POLICY_SLUG`,
   `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` if they differ from the defaults above) and
   the **secret** `SIGNPATH_API_TOKEN`.
4. Push a version tag and approve the signing request in SignPath. The signed
   installer and portable exe replace the unsigned ones before `SHA256SUMS.txt` is
   generated. The ZIP distributable is built before signing and therefore still
   contains the unsigned `win-unpacked` executable; treat the signed installer or
   portable exe as the signed deliverables.

### Route 2 — a cloud-signing CA

The CA gives you a signing client and a certificate. The private key never leaves
their HSM, and the client presents a local interface that signing tools can use.

For electron-builder the integration depends on the provider: some expose a PKCS#11
module that `electron-builder` can be pointed at, others ship a `signtool`-compatible
wrapper. Follow the provider's electron-builder instructions rather than the old PFX
recipe — `CSC_LINK` alone will not work unless the provider explicitly emulates it.

**Already wired in CI:** `.github/workflows/release.yml` passes `WIN_CSC_LINK` and
`WIN_CSC_KEY_PASSWORD` from repository secrets to the build step. Add those two secrets
(a path/URL/base64 of a signing payload accepted by electron-builder) and the next
tagged release is signed without further edits. The `Verify code signature` step then
requires both executables to report `Valid`; when the secrets are absent it simply
records `unsigned` and the release notes say so.

### Route 3 — Azure Trusted Signing

Microsoft's service, configured directly in the builder config:

```yaml
win:
  azureSignOptions:
    publisherName: "Your Publisher Name"
    endpoint: "https://eus.codesigning.azure.net/"
    codeSigningAccountName: "<account>"
    certificateProfileName: "<profile>"
```

Identity validation is part of onboarding, and its requirements for individuals are
stricter than for organisations — confirm you qualify before paying for anything.

## Can I sign it myself? No — and here is the measurement

A self-signed certificate is easy to create and will genuinely sign the binary. It
changes nothing for anyone else, because the root it chains to is not in their trust
store. Measured on this tree, 2026-12-12:

```powershell
$cert = New-SelfSignedCertificate -Type CodeSigningCert `
  -Subject "CN=Looma Desk (self-signed test)" -KeyUsage DigitalSignature `
  -CertStoreLocation "Cert:\CurrentUser\My"
Set-AuthenticodeSignature -FilePath ".smoke\sign-test\signed-copy.exe" -Certificate $cert
```

| Step | Result |
|---|---|
| create certificate | succeeded (`CN=Looma Desk (self-signed test)`) |
| sign a copy of the packaged exe | succeeded — the file carries an Authenticode signature |
| `Get-AuthenticodeSignature` on the same machine | `UnknownError` — 已处理证书链，但是在不受信任提供程序信任的根证书中终止 |
| on a stranger's machine | same, plus SmartScreen: self-signed binaries are treated as untrusted |

Microsoft's own comparison table says it plainly: self-signed is for *development and
local testing*, or for a company that rolls its own root out through group policy.
For public distribution it "prevents public users from installing". So a self-signed
build is useful for exactly two things here: internal testers who import the root,
and proving the signing pipeline works before a real certificate arrives.

`scripts/sign-local.ps1` does that, and refuses to touch a file in `release/` — an
artifact's published SHA-256 must keep matching the bytes you shipped.

## Which route fits a China-based individual in 2026

Figures below were checked against provider pages in December 2026. They change; the
shape does not.

| Route | Cost | Can a mainland individual apply? | Publisher name shown to users |
|---|---|---|---|
| **SignPath Foundation** | 0 | yes, if the project is public, actively released, OSI-licensed, and every release is manually approved | `SignPath Foundation` — not your name |
| **Certum Open Source** | ≈ €25–69/yr | yes | `Open Source Developer <your name>` |
| **OV certificate** (Certum / SSL.com / DigiCert) | ≈ $150–300/yr | yes — Certum accepts individual developers | your own name or company |
| **Azure Artifact Signing** (ex Trusted Signing) | $9.99/mo | **no** — individuals only in the US and Canada; organisations need three years of verifiable tax history in a listed country | your verified identity |
| **EV certificate** | $400+/yr | yes | your own name |
| **Microsoft Store (MSIX)** | 0 | yes | Microsoft re-signs the package |

Three facts that change the decision:

- Since **2026-02-27** a publicly-trusted code-signing certificate is capped at
  **459 days**, so you renew at least every 15 months — and reputation may start over
  with a new certificate.
- Since **2024**, EV no longer bypasses SmartScreen on day one. The extra money buys
  identity, not silence.
- **Signing never removes the warning immediately.** Reputation accrues per validated
  publisher identity over downloads; expect weeks. This project already publishes
  `SHA256SUMS.txt`, which is what a careful downloader checks anyway.

For this repository the cheapest honest route is SignPath Foundation: the licence
(Apache-2.0) and the CI build already match its requirements. The trade-off is that
the signature names the Foundation, and every release needs a human approval.

## Verifying a Windows signature

```powershell
Get-AuthenticodeSignature "release\Looma Desk-<version>-x64.exe" |
  Format-List Status, StatusMessage, SignerCertificate
```

`Status` must be `Valid`. `NotSigned` means the signing step did not run or its
credentials were not visible to the build. `node scripts/verify-signature.mjs` runs
the same check over both release executables and exits non-zero when `--require-signed`
is passed (or `--require-when-configured` while `WIN_CSC_LINK`/`CSC_LINK` is set).

## What signing does and does not buy you

| Benefit | Immediate? |
|---|---|
| The installer verifies its publisher and cannot be silently modified | yes |
| Enterprise policy and some SmartScreen configurations allow the install | yes |
| The "Windows protected your PC" prompt disappears | **no** — reputation accrues per certificate over downloads |

The last row is the one that surprises people. A brand-new certificate does not make
SmartScreen disappear on day one; it starts building reputation from zero. So signing
is worth doing for verifiability and for enterprise installs, but do not expect the
warning to vanish immediately.

Meanwhile, **publish the hash regardless**. Every release from
`.github/workflows/release.yml` includes `SHA256SUMS.txt`, which lets a downloader
check bytes independently of any signature:

```powershell
Get-FileHash "Looma Desk-<version>-x64.exe" -Algorithm SHA256
```

On GitHub the attachment is served with dots instead of spaces
(`Looma.Desk-<version>-x64.exe`), so hash the downloaded dotted name;
`SHA256SUMS.txt` keeps the local name but lists the same bytes.

## Signing `SHA256SUMS.txt` (offline Ed25519)

`SHA256SUMS.txt` ships beside the installer it describes, so by itself it only
proves a download matches whatever the release page said — whoever can replace
the installer on a release can replace the sums too. The in-client updater
therefore supports a detached Ed25519 signature over the exact bytes of
`SHA256SUMS.txt`, published as `SHA256SUMS.txt.sig` (base64, one line) and
verified against a public key pinned in the app
(`UPDATE_CHECKSUM_PUBLIC_KEY_PEM` in `src/host/update-signature.ts`) **before**
any installer byte is downloaded:

- A release that publishes `SHA256SUMS.txt.sig` **must** verify. A bad or
  malformed signature — or a signature a build cannot check because no public
  key is pinned in it yet — refuses the download. There is no silent downgrade
  from signed to unsigned.
- A release with no signature file keeps hash-only verification, and the
  update card says so: 未签名校验和 / "Unsigned checksums".

This is independent of Authenticode signing above: it needs no certificate,
no CA and no CI secret, because the key is held offline by the maintainer.
It proves the checksum file came from the key holder; it does not make
SmartScreen go away.

### One-time setup: generate the key pair and pin the public key

Generate the pair somewhere **outside** this repository (a private key must
never be committed, and `scripts/sign-checksums.mjs` refuses to read one from
inside the tree):

```bash
mkdir -p ~/looma-signing && cd ~/looma-signing
openssl genpkey -algorithm ed25519 -out looma-checksum-private.pem
openssl pkey -in looma-checksum-private.pem -pubout -out looma-checksum-public.pem
chmod 600 looma-checksum-private.pem   # keep an offline backup; losing it means rotating (below)
cat looma-checksum-public.pem
```

Paste the public key PEM into `UPDATE_CHECKSUM_PUBLIC_KEY_PEM` in
`src/host/update-signature.ts` (replacing `null`) and ship that in a release
**before** the first signed release: a build without the pinned key refuses a
signed release rather than trusting it unverified, so the order matters.
Users on the last unsigned-checksum build update once on hash alone, and
every build after that enforces the signature.

### Per release: sign and publish

The release workflow also runs `node scripts/verify-release.mjs --provenance`
right after the build: the packaged `build-info.json` must name the pushed
commit and tree, and the zip's `app.asar` must match the unpacked tree byte for
byte before any signature or checksum is produced.

After `SHA256SUMS.txt` is final (after any Authenticode signing, since that
changes the installer bytes and therefore the sums):

```bash
node scripts/sign-checksums.mjs --key ~/looma-signing/looma-checksum-private.pem
# or: LOOMA_CHECKSUM_PRIVATE_KEY=~/looma-signing/looma-checksum-private.pem node scripts/sign-checksums.mjs
node scripts/sign-checksums.mjs --verify --pubkey ~/looma-signing/looma-checksum-public.pem
# the gate the release workflow runs: the key pinned in the app must verify it too
node scripts/sign-checksums.mjs --verify --pinned
```

Place the signature at `release/SHA256SUMS.txt.sig` next to the freshly
generated `release/SHA256SUMS.txt`. The release workflow owns the rest:

- Before publishing, it runs `sign-checksums.mjs --verify --pinned`. A `.sig`
  that does not verify against `UPDATE_CHECKSUM_PUBLIC_KEY_PEM` — including
  while that constant is still `null` — **fails the release** instead of
  shipping a signature every installed build would refuse.
- When no `.sig` is present, it deletes any stale `SHA256SUMS.txt.sig` left on
  an earlier run of the same tag, so an old signature is never paired with a
  new checksum file.
- When the `.sig` exists and verifies, a final release step attaches it to the
  release beside `SHA256SUMS.txt`.

No workflow secret is involved because signing happens offline. If signing
ever moves into CI, the private key becomes a repository secret and this
section's threat model changes — decide that deliberately, not by convenience.

### Rotation and compromise

To rotate: generate a new pair, pin the new public key, ship one release
signed with the **old** key (so installed builds accept it), then sign
subsequent releases with the new key. If the private key leaks, anyone
holding it can sign a malicious checksum file for every installed build that
pins the matching public key; rotate immediately and treat the pinned key as
burned — there is no revocation channel to already-installed builds beyond
shipping them an update they will accept, which is why the offline backup
and the `chmod 600` matter.

## Build the installer from an ASCII-only path

`electron-builder`'s NSIS and portable targets both work by **generating an
executable and then running it** to extract the uninstaller or to self-extract. Both
steps fail when the output directory contains non-ASCII characters, and they fail in
a way that is easy to misread:

| Target | Symptom |
|---|---|
| `nsis` | `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`, exit code `null`, against a truncated `Looma Desk-<version>-x64.exe` (a few hundred KB instead of ~116 MB) |
| `portable` | the built `.exe` launches and shows a modal **"NSIS Error — Error writing temporary file. Make sure your temp folder is valid."** |

The message names the temp folder, which sends you looking in entirely the wrong
place: the temp folder is fine, and the same binary copied to `C:\` runs and exits
cleanly. What fails is the path the generated stub is asked to work from.

Measured on this project (2026-12-09), same source, same machine:

| Output directory | `portable` |
|---|---|
| `D:\DSH工作区\looma-desk\release` | NSIS Error dialog |
| `C:\looma-portable-test` | runs, exit code 0 |

| Output directory | `nsis` |
|---|---|
| `D:\DSH工作区\looma-desk\release` | FAILED, truncated 0.2 MB artefact |
| `C:\looma-release` | PASS, 116.4 MB installer, silent install verified |

So if the checkout lives under a path with non-ASCII characters, build the installer
elsewhere:

```powershell
# Keep the source where it is; redirect only the installer output.
$cfg = Get-Content electron-builder.yml -Raw
$cfg = $cfg -replace '(?m)^directories:\r?\n  output: release', "directories:`n  output: C:/looma-release"
Set-Content -Path eb-ascii.yml -Value $cfg -Encoding utf8

node node_modules/electron-builder/cli.js --win nsis --config eb-ascii.yml
```

The `zip` target is unaffected — it only archives files and never executes the
result, which is why a zip build succeeds from the same non-ASCII path. GitHub's
Windows runners use ASCII paths, so CI is not affected.

## macOS

```bash
export CSC_LINK=/secure/looma-developer-id.p12
export CSC_KEY_PASSWORD='<password>'
export APPLE_ID='<apple-id>'
export APPLE_APP_SPECIFIC_PASSWORD='<app-specific-password>'
export APPLE_TEAM_ID='<team-id>'
pnpm run dist
```

Apple's Developer ID certificates are a separate programme from the CA/B Forum rules
above: Apple issues a `.p12` through your developer account, and you sign locally.
`electron-builder` signs, then notarises and staples the ticket. Without
notarisation, Gatekeeper blocks the app on first launch even when it is signed.

Verify:

```bash
codesign --verify --deep --strict --verbose=2 "release/mac/Looma Desk.app"
spctl --assess --type execute --verbose=4 "release/mac/Looma Desk.app"
xcrun stapler validate "release/mac/Looma Desk.app"
```

## Linux

AppImage and deb do not require a signature to run. If you want one, sign the
AppImage and publish the detached signature next to it:

```bash
gpg --detach-sign --armor "release/Looma Desk-<version>-x86_64.AppImage"
```

## Recommended practices

1. **Never commit key material.** Use environment variables or your CI secret store.
2. **Sign in CI, not on a laptop.** Then the key exists only in the runner's secret
   scope, or not at all when the HSM holds it. A laptop build is for testing.
3. **Timestamp every signature.** Otherwise the signature dies with the certificate.
4. **Publish the hash.** Already done in the release workflow; it lets users check a
   download independently of the signature.
5. **Keep the certificate out of the app.** It signs the installer; it is never a
   runtime asset.
6. **Rotate on compromise.** If a key leaks, revoke it with the provider before
   publishing anything else.

## Release checklist — signature status is a checked item, not an assumption

Every release, before announcing it:

1. `pnpm run verify` green on the tagged commit (includes the coverage
   thresholds and the looma-node packaging dry run).
2. Release workflow green; the five assets (NSIS, zip, portable,
   `SHA256SUMS.txt`, `sbom.cdx.json`) attached to the GitHub Release.
3. **Signature status checked and stated honestly.** Read the workflow's
   `Verify code signature` step output (`node scripts/verify-signature.mjs
   --github-output --require-when-configured`) and confirm the release notes
   match reality:
   - If a signing route is configured (`SIGNPATH_ORGANIZATION_ID` variable or
     `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` secrets), both executables must
     report `Valid` — the step fails the release otherwise. Spot-check one
     downloaded asset with `Get-AuthenticodeSignature` and confirm the signer
     is the expected publisher.
   - If no route is configured, the step records `unsigned` and the release
     notes must say the build is unsigned and point at `SHA256SUMS.txt`.
     Never describe an unsigned build as signed, and never drop the
     `SHA256SUMS.txt` asset because a signature exists.
4. Download one asset from the published release and check its SHA-256
   against the attached `SHA256SUMS.txt` (hash the dotted GitHub name).
5. In-client update path: from the previous version, check → download →
   verify → install reaches the new version, or the failure is recorded in
   `VERIFICATION.md` as unverified rather than assumed working.

## What this project does today

As of 0.7.5 (2026-12-27): **every published release is unsigned.** The
SignPath material is prepared in-repo (`.signpath/artifact-configuration.xml`,
workflow steps gated on `SIGNPATH_ORGANIZATION_ID`, README code-signing
policy) but the SignPath Foundation application has not been submitted or
approved, and no `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` secrets are configured,
so the signing steps skip and the workflow records `unsigned`. Turning
signing on is the application + variable/secret setup in Route 1 above; no
code change is needed.

| Platform | State |
|---|---|
| Windows | NSIS, zip and portable all build and publish; **unsigned** (all releases through 0.7.5). SignPath route prepared, not active |
| macOS | DMG target configured; signing and notarisation require your Apple credentials |
| Linux | AppImage target configured; no signature |

Verified 2026-12-09 on Windows 10 (build 19044), Electron 45.4.1:

- `zip` — 147 MB, extracted and launched: `packaged true`, backend started, renderer
  served, `/api/health` answered 200.
- `nsis` — 116.4 MB, `installer /S /D=C:\looma-installed` exited 0, and the installed
  `Looma Desk.exe` launched with a real window (`MainWindowTitle = Looma Desk`) and a
  healthy backend.
- `portable` — 105.8 MB; launches **only from an ASCII path**, see above.

The build reads no signing configuration from files in the repository, so a fresh
clone builds an unsigned artefact rather than failing or shipping a shared key.

import { releaseEditorial } from "./pr-release-note.mjs"

function kindOf(title) {
  if (/\b(security|vulnerability|CVE-\d+)\b/i.test(title)) return "security"
  if (/^feat(ure)?\b/i.test(title)) return "new"
  if (/^fix\b/i.test(title)) return "fixed"
  return "improved"
}

export function releaseNotes({
  repository,
  tag,
  previousTag,
  publishedAt,
  prs,
}) {
  const url = `https://github.com/${repository}`
  return {
    schema: 1,
    repo: repository.split("/").at(-1),
    tag,
    publishedAt,
    previousTag,
    compareUrl: previousTag ? `${url}/compare/${previousTag}...${tag}` : null,
    products: [
      {
        product: "openauth",
        ...releaseEditorial(prs, kindOf),
        technical: prs.map(({ number, title }) => ({
          pr: number,
          title: kindOf(title) === "security" ? "Security fix" : title,
          url: `${url}/pull/${number}`,
          area: "openauth",
        })),
        migrations: [],
        deployed: [{ name: "@al-ummah-now/openauth", version: tag.slice(1) }],
      },
    ],
  }
}

function plain(value) {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/[&<>@]/g, (char) => `&#${char.charCodeAt(0)};`)
    .replace(/[\\`*_\[\]|]/g, "\\$&")
}

export function releaseMarkdown(notes) {
  const [product] = notes.products
  return [
    `## OpenAuth ${notes.tag}`,
    "",
    ...(product.summary
      ? [plain(product.summary.en), "", plain(product.summary.ar), ""]
      : []),
    ...product.highlights.flatMap(({ en, ar }) => [
      `- ${plain(en)}`,
      `  - ${plain(ar)}`,
    ]),
    "",
    "### Technical details",
    "",
    ...product.technical.map(
      ({ title, pr, url, area }) =>
        `- ${plain(title)} ([#${pr}](${url})) — ${area}`,
    ),
    ...product.deployed.map(
      ({ name, version }) => `- Published \`${name}\` \`${version}\``,
    ),
    ...(notes.compareUrl ? ["", `[Full changelog](${notes.compareUrl})`] : []),
    "",
  ].join("\n")
}

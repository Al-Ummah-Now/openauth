const copy = {
  new: {
    en: "Includes new sign-in features.",
    ar: "يتضمّن مزايا جديدة لتسجيل الدخول.",
  },
  improved: {
    en: "Includes improvements to the sign-in service.",
    ar: "يتضمّن تحسينات على خدمة تسجيل الدخول.",
  },
  fixed: {
    en: "Fixes problems with the sign-in service.",
    ar: "يُصلح مشكلات في خدمة تسجيل الدخول.",
  },
  security: { en: "Security fix", ar: "إصلاح أمني" },
}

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
  const groups = new Set(prs.map(({ title }) => kindOf(title)))
  const summaryKind =
    ["new", "fixed", "improved", "security"].find((kind) => groups.has(kind)) ??
    "improved"
  const highlights = prs.map(({ title, body = "" }) => {
    const kind = kindOf(title)
    if (kind === "security") return { ...copy.security, kind }
    const en = body?.match(/^Release note:\s*([^\r\n]+)/im)?.[1]?.trim()
    const ar = body?.match(/^Release note \(ar\):\s*([^\r\n]+)/im)?.[1]?.trim()
    return ar && !/[\p{Script=Latin}0-9·]/u.test(ar) && en
      ? { en, ar, kind }
      : { ...copy[kind], kind }
  })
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
        summary: copy[summaryKind],
        highlights: [
          ...new Map(
            highlights.map((item) => [JSON.stringify(item), item]),
          ).values(),
        ],
        technical: prs.map(({ number, title }) => ({
          pr: number,
          title: kindOf(title) === "security" ? copy.security.en : title,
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
    product.summary.en,
    "",
    product.summary.ar,
    "",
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

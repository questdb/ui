import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SafeMarkdown } from "./SafeMarkdown"

const render = (markdown: string, allowImages: boolean | "inline" = false) =>
  renderToStaticMarkup(
    <SafeMarkdown allowImages={allowImages}>{markdown}</SafeMarkdown>,
  )

describe("SafeMarkdown", () => {
  it("never renders images by default", () => {
    const html = render("![pixel](http://evil.example/track.png)")
    expect(html).not.toContain("<img")
    expect(html).not.toContain("track.png")
  })

  it("preserves inline image syntax in notebook code examples", () => {
    // When
    const html = render("```md\n![sample](data:image/png;base64,AAAA)\n```")

    // Then
    expect(html).toContain("![sample](data:image/png;base64,AAAA)")
    expect(html).not.toContain("inline-image:")
  })

  it("preserves literal image syntax in assistant code examples", () => {
    const html = render(
      "```md\n![sample](data:image/png;base64,AAAA)\n```",
      "inline",
    )

    expect(html).toContain("![sample](data:image/png;base64,AAAA)")
    expect(html).not.toContain("inline-image:")
  })

  it("renders images when allowImages and src is http(s)/data:image", () => {
    expect(render("![ok](https://example.com/a.png)", true)).toContain("<img")
    expect(render("![ok](data:image/png;base64,iVBORw0KGgo=)", true)).toContain(
      "<img",
    )
  })

  it.each([
    [
      "data:image/png;base64,iVBORw0KGgo=",
      "data:image/png;base64,iVBORw0KGgo=",
    ],
    ["data:image/jpeg;base64,AAAA", "data:image/jpeg;base64,AAAA"],
    [
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    ],
    ["data:image/webp;base64,UklGRg==", "data:image/webp;base64,UklGRg=="],
    ["DATA:IMAGE/PNG;BASE64,AbCd+12/=", "data:image/png;base64,AbCd+12/="],
    ["data:Image/WebP;base64,AA==", "data:image/webp;base64,AA=="],
  ] as const)(
    "renders allowlisted raster data URI %s normalized to %s",
    (input, expected) => {
      // Given
      const markdown = `![ok](${input})`

      // When
      const allowedHtml = render(markdown, true)
      const inlineHtml = render(markdown, "inline")

      // Then
      expect(allowedHtml).toContain(`<img src="${expected}" alt="ok"`)
      expect(inlineHtml).toContain(`<img src="${expected}" alt="ok"`)
    },
  )

  it.each([
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:image/svg+xml,<svg/>",
    "data:image/bmp;base64,AAAA",
    "data:image/x-icon;base64,AAAA",
    "data:image/png;charset=utf-8;base64,AAAA",
    "data:image/png;base64,",
    "data:image/png;base64,===",
    "data:image/png;base64,AA=AA",
    "data:image/png;base64,AAAA===",
    "data:image/png;base64,not!base64",
  ])("drops disallowed or malformed inline data URI %s", (uri) => {
    // Given
    const markdown = `![bad](${uri})`

    // When
    const allowedHtml = render(markdown, true)
    const inlineHtml = render(markdown, "inline")

    // Then
    expect(allowedHtml).toBe("<p></p>")
    expect(inlineHtml).toBe("<p></p>")
  })

  it("shows images a model sends inline, and only links the remote ones it writes", () => {
    // When
    const inline = render(
      "![chart](data:image/png;base64,iVBORw0KGgo=)",
      "inline",
    )
    const remote = render("![leak](https://evil.example/?d=secret)", "inline")

    // Then
    expect(inline).toContain("<img")
    expect(remote).not.toContain("<img")
    expect(remote).toContain('href="https://evil.example/?d=secret"')
    expect(remote).toContain("Image: leak (evil.example)")
    expect(remote).toContain('title="Not loaded automatically"')
  })

  it("renders a remote image inside a link as a span so the enclosing link handles clicks", () => {
    // Given
    const markdown =
      "[![badge](https://img.example/a.png)](https://docs.example/page)"

    // When
    const html = render(markdown, "inline")

    // Then
    expect(html.match(/<a\b/g)).toHaveLength(1)
    expect(html).toContain('href="https://docs.example/page"')
    expect(html).not.toContain('href="https://img.example/a.png"')
    expect(html).toContain(
      '<span title="Not loaded automatically" data-hook="markdown-remote-image">Image: badge (img.example)</span>',
    )
  })

  it("preserves the reply when a remote image URL is malformed", () => {
    // When
    const html = render("Before ![chart](https://) after **text**.", "inline")

    // Then
    expect(html).toContain("<span>chart</span>")
    expect(html).toContain("<strong>text</strong>")
    expect(html).not.toContain("href=")
  })

  it("names a local image a model writes, which the browser cannot load", () => {
    // When
    const path = render("![heat map](/tmp/out/heat%20map.png)", "inline")
    const url = render("![](file:///tmp/chart.png)", "inline")
    const script = render("![x](javascript:alert(1))", "inline")

    // Then
    expect(path).not.toContain("<img")
    expect(path).toContain("Image: heat map (heat map.png)")
    expect(url).toContain("Image (chart.png)")
    expect(script).toBe("<p></p>")
  })

  it("shows a model's link to a local file as text with its path", () => {
    // When
    const path = render("[Open the chart](/Users/me/chart.png)", "inline")
    const url = render("[notes](file:///tmp/notes.txt)", "inline")
    const web = render("[docs](https://questdb.com/docs)", "inline")

    // Then
    expect(path).not.toContain("<a")
    expect(path).toContain('title="/Users/me/chart.png"')
    expect(path).toContain("Open the chart")
    expect(url).not.toContain("<a")
    expect(url).toContain('title="file:///tmp/notes.txt"')
    expect(web).toContain('href="https://questdb.com/docs"')
  })

  it("neutralizes scheme-only http(s) links without slashes while keeping valid web links", () => {
    // Given
    const schemeOnlyHttps = "[note](https:path)"
    const schemeOnlyHttp = "[note](http:path)"
    const httpsLink = "[site](https://example.com)"
    const mailtoLink = "[email](mailto:support@example.com)"
    const telLink = "[phone](tel:+15551234)"
    const anchorLink = "[section](#anchor)"

    // When
    const httpsPathHtml = render(schemeOnlyHttps, "inline")
    const httpPathHtml = render(schemeOnlyHttp, "inline")
    const httpsHtml = render(httpsLink, "inline")
    const mailtoHtml = render(mailtoLink, "inline")
    const telHtml = render(telLink, "inline")
    const anchorHtml = render(anchorLink, "inline")

    // Then
    expect(httpsPathHtml).toBe(
      '<p><span title="https:path" data-hook="markdown-local-link">note</span></p>',
    )
    expect(httpPathHtml).toBe(
      '<p><span title="http:path" data-hook="markdown-local-link">note</span></p>',
    )
    expect(httpsHtml).toContain("<a ")
    expect(httpsHtml).toContain('href="https://example.com"')
    expect(httpsHtml).toContain('target="_blank"')
    expect(httpsHtml).toContain('rel="noopener noreferrer"')
    expect(mailtoHtml).toContain("<a ")
    expect(mailtoHtml).toContain('href="mailto:support@example.com"')
    expect(telHtml).toContain("<a ")
    expect(telHtml).toContain('href="tel:+15551234"')
    expect(anchorHtml).toContain("<a ")
    expect(anchorHtml).toContain('href="#anchor"')
  })

  it("renders a large inline image whole", () => {
    // Given
    const data = `data:image/png;base64,${"A".repeat(2_000_000)}`

    // When
    const html = render(`Before ![big](${data}) after **bold**`, "inline")

    // Then
    expect(html).toContain(`src="${data}"`)
    expect(html).toContain("<strong>bold</strong>")
  })

  it("keeps the destination prefix for angle-bracketed inline images", () => {
    const data = "data:image/png;base64,AAAA"
    expect(render(`![sample](  <${data}>)`, "inline")).toContain(
      `src="${data}"`,
    )
    expect(render(`\`![sample](  <${data}>)\``, "inline")).toContain(
      `![sample](  &lt;${data}&gt;)`,
    )
  })

  it("drops images with unsafe src even when images are allowed", () => {
    expect(render("![x](javascript:alert(1))", true)).not.toContain("<img")
    expect(render("![x](vbscript:msgbox(1))", true)).not.toContain("<img")
  })

  it("escapes raw HTML — no live script or event-handler element", () => {
    const html = render("<script>alert(1)</script>")
    // Raw HTML is escaped to inert text, never a live element.
    expect(html).not.toContain("<script")
    const imgHtml = render('<img src=x onerror="alert(1)">', true)
    // The raw <img> is escaped (rendered as text), not emitted as an element.
    expect(imgHtml).toContain("&lt;img")
    expect(imgHtml).not.toMatch(/<img[^>]*onerror/i)
  })

  it("opens http(s) links in a new tab with noopener noreferrer", () => {
    const html = render("[site](https://example.com)")
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it("does not add target/rel to relative or anchor links", () => {
    const html = render("[here](#section)")
    expect(html).not.toContain('target="_blank"')
  })

  it.each([
    ["javascript:alert(1)", false],
    ["vbscript:msgbox", true],
    ["javascript:alert(1)", "inline"],
  ] as const)(
    "renders a %s link inert, without an href (allowImages: %s)",
    (url, allowImages) => {
      // When
      const html = render(`[call me](${url})`, allowImages)

      // Then a click does nothing: an empty href would reload the console
      expect(html).toMatch(/<a(?![^>]*\shref=)[^>]*>call me<\/a>/)
    },
  )

  // An empty href would navigate to the current page and reload the console.
  it.each(["javascript:alert(1)", "file:///etc/hosts", "vscode://file/x"])(
    "renders a link to %s without an href",
    (url) => {
      expect(render(`[x](${url})`)).toMatch(/<a(?![^>]*\shref=)[^>]*>x<\/a>/)
    },
  )

  it.each([false, true, "inline"] as const)(
    "keeps tel: links (allowImages: %s)",
    (allowImages) => {
      expect(render("[call](tel:+15551234)", allowImages)).toContain(
        'href="tel:+15551234"',
      )
    },
  )

  it("renders GFM tables by default", () => {
    const html = render("| a | b |\n| - | - |\n| 1 | 2 |")
    expect(html).toContain("<table")
  })
})

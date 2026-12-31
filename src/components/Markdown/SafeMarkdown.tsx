import React, { createContext, useContext, useMemo } from "react"
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type Options,
  type UrlTransform,
} from "react-markdown"
import remarkGfm from "remark-gfm"

// The security boundary for every markdown surface in the app (notebook
// markdown cells, AI chat, News). It renders only the configured
// <ReactMarkdown> — no wrapper element — so each call site keeps its own
// styled container.
//
// Guarantees:
//   - No raw HTML: react-markdown@10 escapes raw HTML by default and we never
//     add rehype-raw, so embedded <script>/<img onerror> stay inert text.
//   - Safe links: http(s) links open in a new tab with rel="noopener
//     noreferrer"; tel: links are kept; other protocols are passed through
//     react-markdown's default urlTransform, which empties javascript: and
//     other unsafe URLs. An emptied link renders without an href, so a click
//     does nothing instead of reloading the console. The default also drops
//     data: and file: URLs, so image sources keep allowlisted raster base64
//     data:image/ (png, jpeg, gif, webp) and file: explicitly; a file: source
//     is never loaded, only named.
//   - Images off by default: dropped entirely unless allowImages is set, in
//     which case only http(s)/data:image sources render. allowImages="inline"
//     renders data:image sources only and links remote ones, so text a model
//     writes cannot make the browser fetch an address it picked (and send
//     data out in it). A local file it names is shown by its name, and a
//     link to one is text with the path: the browser cannot open either,
//     and would read a path as an address on the console's own server.

// Parsing markdown is slow on a long URL: a message with a 2 MB inline image
// takes over a second, on every streamed piece. Each image's data is swapped
// for a short key before parsing and put back when the image renders.
const INLINE_IMAGE_KEY = "inline-image:"
const INLINE_IMAGE_SUBTYPES = "png|jpeg|gif|webp"
const INLINE_IMAGE_BASE64 = "[A-Za-z0-9+/]+={0,2}"
const INLINE_IMAGE_DATA = new RegExp(
  `(\\]\\(\\s*<?)(data:image\\/(?:${INLINE_IMAGE_SUBTYPES});base64,${INLINE_IMAGE_BASE64})(?=[>\\s)]|$)`,
  "gi",
)
const DATA_IMAGE_URL = new RegExp(
  `^data:image\\/(${INLINE_IMAGE_SUBTYPES});base64,(${INLINE_IMAGE_BASE64})$`,
  "i",
)

type MarkdownNode = {
  value?: string
  url?: string
  alt?: string
  children?: MarkdownNode[]
}

const randomNonce = (): string => {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

const withInlineImagesKeyed = (markdown: string) => {
  let prefix: string | null = null
  const images: string[] = []
  const keyed = markdown.replace(
    INLINE_IMAGE_DATA,
    (_, destination: string, data: string) => {
      if (prefix === null) {
        do {
          prefix = `${INLINE_IMAGE_KEY}${randomNonce()}:`
        } while (markdown.includes(prefix))
      }
      images.push(data)
      return `${destination}${prefix}${images.length - 1}:`
    },
  )
  if (!images.length || prefix === null) {
    return { markdown, restoreInlineImages: null }
  }
  const pattern = new RegExp(`${prefix}(\\d+):`, "g")
  // Restore keys after parsing, not just in destinations: text and code
  // examples can contain literal Markdown image syntax too.
  const restoreInlineImages = () => (tree: MarkdownNode) => {
    const restored = new Set<number>()
    const restore = (value: string) =>
      value.replace(pattern, (key, rawIndex: string) => {
        const index = Number(rawIndex)
        if (restored.has(index)) return key
        const data = images[index]
        if (data === undefined) return key
        restored.add(index)
        return data
      })
    const visit = (node: MarkdownNode) => {
      if (node.value !== undefined) node.value = restore(node.value)
      if (node.url !== undefined) node.url = restore(node.url)
      if (node.alt !== undefined) node.alt = restore(node.alt)
      node.children?.forEach(visit)
    }
    visit(tree)
  }
  return {
    markdown: keyed,
    restoreInlineImages,
  }
}

const isHttpUrl = (value?: string): boolean =>
  typeof value === "string" && /^https?:\/\//i.test(value)

const normalizeDataImage = (value: string): string | null => {
  const match = DATA_IMAGE_URL.exec(value)
  return match
    ? `data:image/${match[1].toLowerCase()};base64,${match[2]}`
    : null
}

const safeImageSrc = (value?: string): string | undefined => {
  if (typeof value !== "string") return undefined
  if (isHttpUrl(value)) return value
  return normalizeDataImage(value) ?? undefined
}

const InsideAnchorContext = createContext(false)

const SafeLink = ({ children, href, ...props }: React.ComponentProps<"a">) => (
  <InsideAnchorContext.Provider value>
    <a
      href={href || undefined}
      {...(isHttpUrl(href)
        ? { target: "_blank", rel: "noopener noreferrer" }
        : {})}
      {...props}
    >
      {children}
    </a>
  </InsideAnchorContext.Provider>
)

const SafeImage = ({
  src: rawSrc,
  alt,
  ...props
}: React.ComponentProps<"img">) => {
  const src = safeImageSrc(typeof rawSrc === "string" ? rawSrc : undefined)
  return src ? <img src={src} alt={alt ?? ""} {...props} /> : null
}

const DropImage = () => null

const WINDOWS_DRIVE_PATH = /^[a-z]:(?:[\\/]|%5c)/i

const decodePath = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const isWebLink = (href: string): boolean =>
  isHttpUrl(href) || /^(mailto:|tel:)/i.test(href) || href.startsWith("#")

const InlineLink = (props: React.ComponentProps<"a">) => {
  const { href, children } = props
  if (typeof href !== "string" || !href || isWebLink(href)) {
    return <SafeLink {...props} />
  }
  return (
    <span title={decodePath(href)} data-hook="markdown-local-link">
      {children}
    </span>
  )
}

const InlineImage = ({
  src: rawSrc,
  alt,
  ...props
}: React.ComponentProps<"img">) => {
  const insideAnchor = useContext(InsideAnchorContext)
  const src = rawSrc
  if (typeof src !== "string" || !src.trim()) return null
  const dataImage = normalizeDataImage(src)
  if (dataImage) return <img src={dataImage} alt={alt ?? ""} {...props} />
  if (/^data:/i.test(src)) return null
  if (isHttpUrl(src)) {
    let host: string
    try {
      host = new URL(src).host
    } catch {
      return <span>{alt || "Image unavailable"}</span>
    }
    const label = alt ? `Image: ${alt} (${host})` : `Image (${host})`
    if (insideAnchor) {
      return (
        <span
          title="Not loaded automatically"
          data-hook="markdown-remote-image"
        >
          {label}
        </span>
      )
    }
    return (
      <SafeLink
        href={src}
        title="Not loaded automatically"
        data-hook="markdown-remote-image"
      >
        {label}
      </SafeLink>
    )
  }
  const name = fileNameOf(src)
  return (
    <span title="Could not be shown" data-hook="markdown-local-image">
      {alt ? `Image: ${alt} (${name})` : `Image (${name})`}
    </span>
  )
}

const WINDOWS_FILE_URL =
  /^file:(?:\/\/[^/]*)?\/(?:[a-z]:(?:[\\/]|%5c)|(?:\\|%5c){2})/i

const isWindowsBackslashPath = (src: string): boolean =>
  WINDOWS_DRIVE_PATH.test(src) ||
  /^(?:\\|%5c)/i.test(src) ||
  WINDOWS_FILE_URL.test(src) ||
  (/^file:\/\//i.test(src) && /(?:\\|%5c)/i.test(src.slice(7).split("/")[0])) ||
  !src.includes("/")

// The last part of a path or file URL, split before decoding so percent-encoded
// separators (%2F) or invalid percent sequences in parent folders stay intact.
const fileNameOf = (src: string): string => {
  const separator = isWindowsBackslashPath(src) ? /[\\/]|%5c/i : /[\\/]/
  const name = src.split(separator).filter(Boolean).pop() ?? src
  return decodePath(name)
}

const urlTransform: UrlTransform = (url, key) => {
  if (key === "src") {
    const dataImage = normalizeDataImage(url)
    if (dataImage) return dataImage
    if (/^file:/i.test(url)) return url
  }
  if (key === "href" && /^tel:/i.test(url)) return url
  return defaultUrlTransform(url)
}

// Chat also keeps file: and Windows drive paths, shown as text and never opened.
const inlineUrlTransform: UrlTransform = (url, key, node) =>
  (key === "href" || key === "src") &&
  (/^file:/i.test(url) || WINDOWS_DRIVE_PATH.test(url))
    ? url
    : urlTransform(url, key, node)

type SafeMarkdownProps = {
  children: string
  allowImages?: boolean | "inline"
  remarkPlugins?: Options["remarkPlugins"]
  components?: Components
}

export const SafeMarkdown = ({
  children,
  allowImages = false,
  remarkPlugins = [remarkGfm],
  components,
}: SafeMarkdownProps) => {
  const merged: Components = {
    a: allowImages === "inline" ? InlineLink : SafeLink,
    ...(allowImages
      ? { img: allowImages === "inline" ? InlineImage : SafeImage }
      : {}),
    // Caller overrides (e.g. chat's LiteEditor code block) layer on top...
    ...components,
    // ...but image policy is enforced LAST so a caller can never re-enable
    // images when allowImages is false.
    ...(allowImages ? {} : { img: DropImage }),
  }

  const keyed = useMemo(
    () =>
      allowImages === "inline"
        ? withInlineImagesKeyed(children)
        : { markdown: children, restoreInlineImages: null },
    [allowImages, children],
  )

  return (
    <ReactMarkdown
      remarkPlugins={
        keyed.restoreInlineImages
          ? [keyed.restoreInlineImages, ...(remarkPlugins ?? [])]
          : remarkPlugins
      }
      components={merged}
      urlTransform={
        allowImages === "inline" ? inlineUrlTransform : urlTransform
      }
    >
      {keyed.markdown}
    </ReactMarkdown>
  )
}

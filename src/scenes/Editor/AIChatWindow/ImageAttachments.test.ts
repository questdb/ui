// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { MAX_IMAGE_BYTES, readImages } from "./ImageAttachments"

const file = (name: string, type: string, size = 4) =>
  new File([new Uint8Array(size)], name, { type })

afterEach(() => {
  vi.restoreAllMocks()
})

describe("readImages", () => {
  it("reads images as base64, and says why it skipped the others", async () => {
    // When
    const { images, error } = await readImages(
      [file("chart.png", "image/png"), file("notes.txt", "text/plain")],
      4,
    )

    // Then
    expect(images).toEqual([{ mimeType: "image/png", data: "AAAAAA==" }])
    expect(error).toBe("Attach PNG, JPEG, GIF or WebP images.")
  })

  it("takes no image over 5 MB, and no more than there is room for", async () => {
    expect(
      (await readImages([file("big.png", "image/png", MAX_IMAGE_BYTES + 1)], 4))
        .error,
    ).toBe("big.png is larger than 5 MB.")
    const { images, error } = await readImages(
      [file("a.png", "image/png"), file("b.png", "image/png")],
      1,
    )
    expect(images).toHaveLength(1)
    expect(error).toBe("A message takes up to 4 images.")
  })

  it("skips 0-byte images before reading them", async () => {
    // Given
    const readSpy = vi.spyOn(FileReader.prototype, "readAsDataURL")
    const empty = file("empty.png", "image/png", 0)
    const valid = file("chart.png", "image/png")

    // When
    const mixed = await readImages([empty, valid], 4)
    const unnamed = await readImages([file("", "image/png", 0)], 4)

    // Then
    expect(readSpy).toHaveBeenCalledTimes(1)
    expect(readSpy).toHaveBeenCalledWith(valid)
    expect(mixed).toEqual({
      images: [{ mimeType: "image/png", data: "AAAAAA==" }],
      error: "empty.png is empty.",
    })
    expect(unnamed).toEqual({ images: [], error: "The image is empty." })
  })
})

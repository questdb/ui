const USER_SCROLLABLE = /auto|scroll|overlay/

/**
 * `target.scrollIntoView(options)`, but outside `scroller` it moves only the
 * boxes the user can scroll too. Boxes with `overflow: hidden` (the console
 * layout, the page) still scroll by script: once one of them overflows,
 * scrollIntoView shifts the whole console and the user cannot scroll it
 * back. Those boxes are put back where they were.
 */
export const scrollIntoViewWithin = (
  target: Element,
  scroller: Element,
  options?: ScrollIntoViewOptions,
) => {
  const fixed: { box: Element; top?: number; left?: number }[] = []
  for (let box = scroller.parentElement; box; box = box.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(box)
    const top = USER_SCROLLABLE.test(overflowY) ? undefined : box.scrollTop
    const left = USER_SCROLLABLE.test(overflowX) ? undefined : box.scrollLeft
    if (top !== undefined || left !== undefined) fixed.push({ box, top, left })
  }
  target.scrollIntoView(options)
  // Assign even an unchanged position: that also cancels a smooth scroll the
  // call has just started on the box.
  for (const { box, top, left } of fixed) {
    if (top !== undefined) box.scrollTop = top
    if (left !== undefined) box.scrollLeft = left
  }
}

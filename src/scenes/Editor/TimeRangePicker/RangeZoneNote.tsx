import React from "react"
import { Box, Text } from "../../../components"
import { World } from "../../../components/icons"
import { getLocalGMTOffset, getLocalTimeZone } from "../../../utils"
import type { RangeZone } from "./utils"

export const RangeZoneNote = ({ zone }: { zone: RangeZone }) => (
  <Box gap="0.5rem" align="center" data-hook="time-range-zone">
    <World size="14px" />
    <Text color="contentPrimary">
      {zone === "utc"
        ? "Times are in UTC"
        : `${getLocalTimeZone()} (${getLocalGMTOffset()})`}
    </Text>
  </Box>
)

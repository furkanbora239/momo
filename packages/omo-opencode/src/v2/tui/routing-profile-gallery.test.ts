import { expect, test } from "bun:test"
import type { RoutingStatus } from "../../native-runtime/routing-profile-rpc"
import { addJevProfile, addProfile, galleryPage, profileTiles } from "./routing-profile-gallery"

const profile = { decision: { kind: "manual" }, pool: { mode: "paused", models: [] }, advisors: [], research: { kind: "off" } } as const
const status: RoutingStatus = {
  revision: "r1", active: "work", profiles: { work: { ...profile, advisors: [], pool: { ...profile.pool, models: [] } } },
  labels: { work: "Araştırma" }, showOnStartup: true,
  legacy: { ...profile, advisors: [], pool: { ...profile.pool, models: [] } },
  jev: { label: "Jev", available: false }, models: [], providers: [],
}

test("keeps the active named profile distinct and puts Add after all saved profiles", () => {
  const tiles = profileTiles(status)
  expect(tiles.map(tile => tile.value)).toEqual(["profile:auto", "profile:work", addProfile])
  expect(tiles.filter(tile => tile.active).map(tile => tile.title)).toEqual(["Araştırma"])
  expect(tiles[1]?.accent).toBe(profileTiles({ ...status, labels: { work: "Renamed" } })[1]?.accent)
})

test("keeps the selection on the visible page at different terminal widths", () => {
  expect(galleryPage(135, 8, 7)).toEqual({ size: 5, start: 5, page: 2, pages: 2 })
  expect(galleryPage(80, 8, 7)).toEqual({ size: 3, start: 6, page: 3, pages: 3 })
  expect(galleryPage(35, 8, 7)).toEqual({ size: 1, start: 7, page: 8, pages: 8 })
})

test("offers the preset only for the confirmed free binding, independently of availability", () => {
  for (const free of [undefined, false, true]) {
    const tiles = profileTiles({ ...status, jev: { ...status.jev, free, available: false } })
    expect(tiles.some(tile => tile.value === addJevProfile)).toBe(free === true)
  }
})

test("does not offer a retired profile for activation", () => {
  const legacy = { ...status.legacy, decision: { kind: "openai-decisions" as const } }
  const tiles = profileTiles({ ...status, legacy, profiles: { work: legacy } })
  expect(tiles.map(tile => tile.value)).toEqual([addProfile])
})

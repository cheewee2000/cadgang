# Rooms: a kitchen as is, from photos and a plan

A proposal. Nothing here is built into CADgang yet. `docs/rooms/try.html` is a working page of the sheet: open it in a
browser. The kitchen in it is made up.

## What it does

1. In Claude Code: "Draw my kitchen as is. The photos and my plan are in this folder." No new button.
2. The room opens in CADgang. Each wall, cabinet and appliance is its own body.
3. The sheet opens, in the CW&T template: the plan and the cabinet wall, in feet and inches.
   Lines nobody has taped are red, with a band as wide as they could be off. Sizes carry a ~.
4. Beside it, what to tape, most useful first. Type a size, press Return: its lines go black and the next one is picked.

![Before any taping](rooms/before.png)

![The counter is taped: its lines are black, and some of the other heights have moved with it](rooms/after.png)

![The room in CADgang](rooms/model.png)

## What one size says about the rest

The plan gives x and y. The heights come from solving where each photo was taken from, so they are tied together: if the
counter is an inch higher than the photos said, the cabinets above it may be too. So typing one in moves the others a little. It's a small help: on the one kitchen taped so far
it didn't bring the others closer on average, so each size that matters still needs a tape.

## What would be added

- `<project>/cadgang/room.json`: the room's sizes, which are taped, and how sure the rest are. Kept with the project, like
  `softgoods.json`.
- `cadgang_room_process`: the steps for Claude to follow, like `cadgang_drawing_process`.
- `cadgang_room_make`: the bodies and the sheet, from `room.json`.
- The sheet window, saving what is typed to `room.json` so the model follows.
- Tests, with a made-up room.

No defaults change.

## Not proven yet

- Done on one real kitchen, with a measured plan. With photos alone, every size would be a guess.
- The ± has been checked against a tape in that one kitchen only. Seven heights, all within 1" of what the photos said. The bands
  got too narrow once some sizes were typed in, so they are wider now, set from those same seven. A second room would test them.
- In `try.html`, typed sizes stay in the browser. They do not reach a model.

## Later, if it is useful

- Ideas as copies with the room locked, and a check that each appliance has the air its maker asks for.
- Start from a phone scan instead of a plan.
- The plan as a DXF, for an architect.

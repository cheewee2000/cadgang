// Tips of the day, for the box at the viewer's lower right (view.js). {A command's label} reads as that command's
// hotkey, the person's own if they remapped it. test/tips.test.js checks every label named here is a command.
export const TIPS = [
  'Click this box for another tip. It goes away once you have seen them all and comes back when a release brings new ones. Tips in the footer hides it.',
  'Right-click anywhere for the menu of every command. Click a hotkey there, then press a new key, to make it your own.',
  '{Fit} fits the model in the window. Double-click a point on the model to centre the view on it.',
  'Shift-click parts to select several, or shift-drag a window: left to right takes the parts fully inside it, right to left every part it touches.',
  '{Hide selected} hides the selected parts. {Show all bodies} shows everything again.',
  'Click a name in the Bodies list to see only that body. SHOW ALL brings the rest back.',
  'Section: pick X, Y or Z, then drag the cut face to move the cut. {Invert section} keeps the other side.',
  '{Measure} measures: click an edge for its length, a circle for its ⌀, two faces for their gap.',
  'While measuring, hold ⌥ for a free point, or ⇧ to turn the axis snap off.',
  'Markups are anchored on the model and saved with the file. Claude sees them through cadgang_screen.',
  'BEZIER draws as in Figma: click for corners, drag for curves, click the first point to close, Enter to end.',
  'Exploded, a part can be dragged along its explode axis or freely to a new spot; ⌥ swaps the two. Reset goes back to the solved explode.',
  '{Nudge explode in (hold to scrub)} and {Nudge explode out (hold to scrub)} nudge the explode. Hold one to scrub.',
  'Point at a part and press {Explode direction of the part under the mouse (or the one selected)} to choose the direction it explodes in.',
  '{Joint / explode mode} switches between Explode and Joint mode: what dragging a part does.',
  '{New joint} starts a joint: click a face on the part that moves, then one on the part it moves on, then pick the motion.',
  'Trackpad or Mouse in the footer sets what two fingers do: turn the model or pan it. ⇧ does the other, and a pinch zooms in both.',
  '{Ruler} shows the grid\'s scale along its edges, in mm or inches.',
  '{Render (global illumination)} renders the view with path-traced light. It sharpens while the view holds still.',
  '{Capture to Desktop} saves a clean picture of the view to the Desktop, with no buttons or panels.',
  'The share icon copies or saves a screenshot with your markups on it, or shares the view to the web.',
  'Save keeps the model, markups, dimensions, section, explode and view in one .cadgang file.',
  'The weight in the footer is an estimate: each shown body\'s volume times its material\'s density. Hover it for the split by material.',
  'Select several bodies and the bar over the view gives them all one material.',
  '{Background: light / dark / dusk / dawn / night} steps the background through light, dark, dusk, dawn and night.',
  '{Orthographic} switches between perspective and orthographic.',
  '{Color parts} gives every body or layer a colour of its own.',
  '{View front} to {View iso} look from the front, back, top, bottom, right, left and iso. A click on the view cube does the same.',
  'Drop a STEP, IGES, STL, OBJ, 3MF, glTF, FBX or DXF file on the window to open it. Each window holds one file; New opens another.',
  'Double-click a picture to edit it: drag to move it, a corner to size it, just outside a corner to turn it.',
  'For scale: the button beside the view cube puts a quarter, a tennis ball or a basketball next to the model.',
  'Planes: Front, Top and Right pass through the model\'s centre. + adds your own, offset from one of them or lying on a face you click.',
  'States: Save keeps where every part sits now. Go puts the parts back there.',
  '{Next look} steps the look: shaded, metal, plastic, glass, materials, x-ray, normals.',
  '⌘Z walks back through what you did to the view: moves, markups, the explode, the section.',
];

/**
 * The tip to show, and what to keep: today's tip again, else the first one not shown yet (`next`: the one after
 * today's). null once every tip has been shown. A tip a release adds has not been shown, so the box comes back for it.
 * state: { seen: [tip…], day, tip }.
 */
export function pickTip(state = {}, day, next = false, tips = TIPS) {
  const seen = new Set((state.seen || []).filter((t) => tips.includes(t)));
  const tip = !next && state.day === day && tips.includes(state.tip) ? state.tip : tips.find((t) => !seen.has(t)) ?? null;
  if (tip) seen.add(tip);
  return { tip, state: { seen: [...seen], day, tip } };
}

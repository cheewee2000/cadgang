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
  // markup
  'While drawing a Bezier, ⌫ takes the last point back.',
  'TEXT writes on a face: click where it goes, type, then Enter.',
  'ADD AN IMAGE puts a PNG or JPEG on a surface: choose the file, click a face, then drag to size it.',
  'A markup tool only starts a mark on the model. A press off the model still turns the view.',
  'The ▾ beside BEZIER sets the pen\'s colour and thickness.',
  'Marks Claude has acted on turn green and stay on the model as a record.',
  '{Clear markup} clears all the markup. ERASE takes off one mark.',
  'With the cadgang-notes mod in Claude Code, a note you pin on the model is sent to Claude by itself once it has text.',
  // bodies and the selection
  '{Selected transparent} makes the selected parts transparent. Clicks pass through a transparent part, so ghost the case and pick what is inside.',
  '{Show only selected} shows only the selected parts.',
  '◐ on a Bodies row makes that body, or a whole folder, transparent.',
  'Right-click a part and choose Rename… to give it a name of your own. Claude sees that name too.',
  'A colour swatch on a Bodies row opens the colours the model already uses. Other… picks any colour.',
  'Drag the grip on the edge of the Bodies list to make the list wider or narrower.',
  'A body name too long for the list ends in …. Hover it for the whole name.',
  'With parts selected, the weight in the footer reads the selection\'s share first.',
  '{Move triad} puts a triad on the selected parts: its arrows slide them along x, y and z, its rings turn them. ⇧ snaps.',
  'Reset move, on the selection bar, puts the selected parts back where the file had them.',
  'Esc cancels the tool in hand.',
  // the view
  'Click an edge or a corner of the view cube for the view between its faces.',
  '{Turn left 90°} and {Turn right 90°} turn the view a quarter turn.',
  'X, Y and Z in the header turn the whole model about the origin; shift-click turns it the other way. The menu beside them sets the degrees per click.',
  'Reset, beside the header\'s X Y Z, puts the model back in the file\'s own orientation.',
  '{Wireframe} switches the wireframe on and off, {Grid} the grid.',
  'mm or in, in the footer, sets the units of the grid and the ruler. In inches the grid steps every ½".',
  'While rendering, the menu beside Render picks the lighting: one sun under a sky, or three studio softboxes.',
  'Ground, in the footer, sets what a render stands on: the background\'s colour, none, white, black or a colour of your own.',
  'A cut is capped, so a hollow wall reads as a ring.',
  'With Measure on, one click on a cylinder\'s face reads its ⌀, on a fillet its R, on a sphere its SR.',
  'Dimensions stay on the model until you click them away or undo. The ones you place are drawn on the sheet Drawing makes.',
  'The look, the background and the toggles beside them are kept per file: reopen a file and it looks as you left it.',
  // explode and joints
  '{Explode all / none} explodes the whole model or puts it back together. {Explode more} and {Explode less} go in steps.',
  'Exploded, a part you drag takes the parts on it along, and its markups.',
  'In Explode mode, right-click a part for its explode direction: auto, or a face you pick.',
  'Joint types: Revolute, Slider, Screw, Cylindrical, Planar, Ball and Fixed. The menu puts the one the two faces suggest first.',
  'A sliding or turning joint shows its range as a dashed track. Drag the dot at either end to set a limit; double-click the dot to free it.',
  'In Joint mode, ⌘-drag a part to set its joint\'s offset along the axis.',
  'Check, on the Joints panel, drives every joint through its range and sets its limits just short of the first crash.',
  'Hover the Joints title for how to make and move joints.',
  'A part can have several joints: make another with New joint and it rides on the ones before it.',
  // files and the app
  '{Send selected to Bambu Studio} sends the selected parts to Bambu Studio, placed as they sit now.',
  '{Save project as…} saves the project under a new name.',
  '{Redo} brings back what {Undo} took away.',
  'A file opened from disk reloads by itself when it changes: export again from your CAD and the view stays where it was.',
  'Recent, in the header, lists the files you opened lately.',
  'Cells, in the footer, opens what Claude is building, beside the model.',
  'A plane you added can be renamed, flipped to the other side or deleted: right-click it in the Bodies list.',
  'A DXF drawing is paper: drag and scroll pan it, and Flip turns the sheet over.',
  'The ▾ beside the scale button also holds printer build volumes. The box\'s outline turns red when the model does not fit.',
  'Add a printer…, at the bottom of the scale menu, takes a build volume of your own.',
  'In the Mac app, CADgang → Check for Updates… looks for a new version now.',
  'The iPhone and iPad app shows what this Mac has open. A mark drawn there reaches Claude like one drawn here.',
  'Markups, moved parts and joints are saved per file. Save puts them all in one .cadgang project.',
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

// G-code for a small CNC mill from a DXF drawing (src/core/gcode.js): what the drawing holds, then the cut file and a
// preview of its toolpath, which opens in the window.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readDrawing, describeDrawing, planJob, writeGcode, previewDxf, cuttingMinutes, OPS, ORIGINS, zeroSaid } from '../core/gcode.js';

const ASK = `Before calling cadgang_gcode, ask the user, ONE question at a time (AskUserQuestion where there are options), and never guess what a machine will do:
1. The machine and what runs it (GRBL, Mach3, LinuxCNC, ...), and its travel in X and Y.
2. The bit: its diameter, and that it is a flat end mill that cuts at its centre (it plunges straight in).
3. The material and its thickness.
4. What each layer is, from cadgang_gcode_layers: cut out along its lines (profile: outsides with the bit outside the line, holes with it inside), a pocket cleared to a depth, holes to drill, lines to engrave on, or not cut (skip). How deep each goes; a cut through goes about 0.3 mm past the thickness.
5. How the part is held. Screws or tape: no tabs. Clamps at the edges: tabs, so it isn't set loose on the last pass.
6. Where zero is. X0 Y0: a corner of the drawing (lower-left by default; many routers home to another corner) or its middle. Z0: the top of the stock (default) or the bed under it, as shops that zero on the spoilboard do; a file made for the other one cuts the stock's thickness too deep or in the air.
7. Feed, plunge rate, how deep each pass goes (stepdown) and the spindle speed, if it is set from the program. If they don't know, propose conservative starting numbers for their machine, material and bit, and say they are starting points to adjust by ear.
First of all, if cadgang_gcode_layers answers units: 'assumed mm', the drawing doesn't say its units: tell the user its size as mm and as inches, ask which it is, and pass units.`;

export function registerGcodeTools(server, { call, ok, fail }) {
  server.registerTool(
    'cadgang_gcode_layers',
    {
      title: 'What a drawing holds, before making G-code',
      description: `Read a DXF drawing for a CNC cut: its units, its size, and each layer with how many closed outlines and open lines it has and their sizes. Call this when the user wants to cut, mill or rout a drawing, or asks for G-code. Then ask, one at a time:\n${ASK}`,
      inputSchema: { path: z.string().describe('Absolute path of the DXF'), units: z.enum(['mm', 'in']).optional().describe("Only when the drawing doesn't say and the user does") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: file, units }) => {
      try { return ok({ ...describeDrawing(readDrawing(fs.readFileSync(file, 'utf8'), { units })), next: ASK }); } catch (e) { return fail(e); }
    }
  );

  server.registerTool(
    'cadgang_gcode',
    {
      title: 'Make G-code for a CNC mill from a drawing',
      description: `Turn a DXF drawing into a G-code file for a small CNC mill or router (GRBL, Mach3, LinuxCNC: G0/G1 only unless arcs is asked for, mm). Call cadgang_gcode_layers first and ask the user its questions; never fill in the machine, bit, material or depths yourself. Each layer is cut as told: profile (default: outsides with the bit outside the line, holes inside), pocket, drill, engrave or skip. Holes and pockets go first and the outsides last. Writes <drawing>.nc and <drawing>.toolpath.dxf next to the drawing and opens the toolpath in the CADgang window. Tell the user what the result says: the size, where zero is, the warnings. Make the first run with air: true (the bit passes 2 mm above the stock) and tell them to run it, watch it, then make it again without air.`,
      inputSchema: {
        path: z.string().describe('Absolute path of the DXF'),
        toolDiameter: z.number().positive().describe('Bit diameter, mm'),
        depth: z.number().positive().describe('How deep the cuts go, mm (a layer can say its own)'),
        stepdown: z.number().positive().describe('Deepest single pass, mm'),
        feed: z.number().positive().describe('Cutting feed, mm/min'),
        plunge: z.number().positive().optional().describe('Plunge feed, mm/min (a third of feed)'),
        rpm: z.number().positive().optional().describe('Spindle speed set by the program (M3 S). Leave out for a spindle started by hand: the program stops (M0) for it'),
        thickness: z.number().positive().optional().describe('Stock thickness, mm: tells which cuts go through (they get the tabs)'),
        layers: z.record(z.object({ op: z.enum(OPS), depth: z.number().positive().optional() })).optional().describe('What each layer is, by name; a layer not named is a profile'),
        tabs: z.object({ count: z.number().int().positive().optional(), width: z.number().positive().optional(), height: z.number().positive().optional() }).optional().describe('Tabs on outsides cut through: count (4), width on the part, mm (6), height from the bottom, mm (2)'),
        stepover: z.number().min(0.1).max(0.5).optional().describe('Pocket ring spacing, as a share of the bit diameter (0.4; above 0.5 a ridge is left)'),
        direction: z.enum(['conventional', 'climb']).optional().describe('conventional (default, kinder to a light machine) or climb'),
        origin: z.enum(ORIGINS).optional().describe("Where X0 Y0 is: a corner of the drawing (lower-left by default), its middle (center), or the drawing's own 0,0"),
        zZero: z.enum(['top', 'bottom']).optional().describe('Where Z0 is: the top of the stock (default) or the bed under it (needs thickness)'),
        safeZ: z.number().positive().optional().describe('Height for moves between cuts, mm above the stock (5)'),
        travel: z.object({ x: z.number().positive(), y: z.number().positive() }).optional().describe("The machine's travel, mm, to check the cut fits"),
        units: z.enum(['mm', 'in']).optional().describe("Only when the drawing doesn't say"),
        air: z.boolean().optional().describe('Lift every Z so the bit passes 2 mm above the stock: the first run'),
        arcs: z.boolean().optional().describe('Write the round stretches of a cut as G2/G3 arcs (I and J from the arc\'s start; the file sets G91.1) instead of short lines: a shorter file and a smoother cut. Only when the user says their controller takes arcs; off by default'),
        out: z.string().optional().describe('Where to write the .nc (next to the drawing)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: file, out, units, ...o }) => {
      try {
        const drawing = readDrawing(fs.readFileSync(file, 'utf8'), { units });
        const job = planJob(drawing, o);
        const nc = out || file.replace(/\.dxf$/i, '') + (o.air ? '.air.nc' : '.nc');
        const preview = nc.replace(/(\.air)?\.nc$/i, '') + '.toolpath.dxf';
        const version = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
        fs.writeFileSync(nc, writeGcode(job, o, { name: path.basename(file), version, date: new Date().toISOString().slice(0, 10) }));
        fs.writeFileSync(preview, previewDxf(job));
        let shown = true;
        try { await call('/view/open', { method: 'POST', body: { paths: [preview] } }); } catch { shown = false; }
        return ok({
          gcode: nc, preview, previewShown: shown,
          units: drawing.unitsFrom,
          zero: zeroSaid(o),
          toolpathMm: job.extentMm,
          cuts: job.cuts,
          deepestMm: job.deepest,
          cuttingMinutes: cuttingMinutes(job),
          air: !!o.air,
          warnings: job.warnings,
        });
      } catch (e) { return fail(e); }
    }
  );
}

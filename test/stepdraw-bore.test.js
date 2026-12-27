// stepdraw's bore_depth, the number a drawing prints beside a blind hole. Needs python3 with OCP (stepdraw/README.md);
// skipped where that is not installed. Before the fix: 80 deep read 60.05, and a turned cup's 20 deep bore read 5.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'stepdraw');
const py = `
import sys, json
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import stepdraw as sd
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.gp import gp_Pnt, gp_Ax2, gp_Dir
def cut(a, b):
    c = BRepAlgoAPI_Cut(a, b); c.Build(); return c.Shape()
cyl = lambda z, r, h: BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(0, 0, z), gp_Dir(0, 0, 1)), r, h).Shape()
out = {}
for depth in (40, 80):   # a 100 tall block, a 10 mm bore from the top
    s = cut(BRepPrimAPI_MakeBox(gp_Pnt(-20, -20, 0), gp_Pnt(20, 20, 100)).Shape(), cyl(100 - depth, 5, depth + 1))
    out[f"block {depth}"] = sd.bore_depth(s, sd.nearest_cylinder(s, (0, 0, 99)))[0]
cup = cut(cyl(0, 10, 25), cyl(5, 5, 21))   # turned: outer r 10, bore r 5, 20 deep over a 5 mm base
out["cup 20"] = sd.bore_depth(cup, sd.nearest_cylinder(cup, (0, 0, 15), rmax=6))[0]
print(json.dumps(out))
`;
const has = spawnSync('python3', ['-c', 'import OCP, reportlab, pypdf'], { encoding: 'utf8' }).status === 0;

test('a blind bore is dimensioned at its own depth, however deep, and in a turned cup', { skip: !has && 'python3 with OCP is not installed' }, () => {
  const r = spawnSync('python3', ['-c', py, dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout.trim().split('\n').pop());
  for (const [what, want] of [['block 40', 40], ['block 80', 80], ['cup 20', 20]]) assert.ok(Math.abs(got[what] - want) < 0.01, `${what}: ${got[what]}`);
});

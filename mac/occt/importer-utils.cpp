#include "importer-utils.hpp"

#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>
#include <BRepTools.hxx>
#include <BRep_Tool.hxx>

#include <Bnd_Box.hxx>
#include <BRepBndLib.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <UnitsMethods.hxx>
#include <OSD_Parallel.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <TopLoc_Location.hxx>
#include <unordered_map>
#include <vector>
#include <cstdlib>
#include <chrono>
#include <cstdio>
#include <atomic>
#include <mutex>
#include <string>

bool reportProgress = false;

void Progress (const char* stage, double fraction)
{
    if (!reportProgress) {
        return;
    }
    // called from the meshing threads, and by OCCT's transfer once for every entity: a line only when it would read differently
    static std::mutex lock;
    static std::string lastStage;
    static int lastPct = -1;
    const int pct = (int) (fraction * 100);
    std::lock_guard<std::mutex> guard (lock);
    if (pct == lastPct && lastStage == stage) {
        return;
    }
    lastPct = pct; lastStage = stage;
    fprintf (stderr, "P %s %.2f\n", stage, pct / 100.0);
}

VectorBuffer::VectorBuffer (const std::vector<uint8_t>& v)
{
    setg ((char*) v.data (), (char*) v.data (), (char*) (v.data () + v.size ()));
}

OcctFace::OcctFace (const TopoDS_Face& face) :
    Face (),
    face (face),
    triangulation (),
    location ()
{
    triangulation = BRep_Tool::Triangulation (face, location);
    if (HasTriangulation ()) {
        triangulation->ComputeNormals ();
    }
}

bool OcctFace::HasNormals () const
{
    return HasTriangulation () && triangulation->HasNormals ();
}

bool OcctFace::GetColor (Color&) const
{
    return false;
}

void OcctFace::EnumerateVertices (const std::function<void (double, double, double)>& onVertex) const
{
    if (!HasTriangulation ()) {
        return;
    }

    gp_Trsf transformation = location.Transformation ();
    for (Standard_Integer nodeIndex = 1; nodeIndex <= triangulation->NbNodes (); nodeIndex++) {
        gp_Pnt vertex = triangulation->Node (nodeIndex);
        vertex.Transform (transformation);
        onVertex (vertex.X (), vertex.Y (), vertex.Z ());
    }
}

void OcctFace::EnumerateNormals (const std::function<void (double, double, double)>& onNormal) const
{
    if (!HasTriangulation () || !triangulation->HasNormals ()) {
        return;
    }

    bool isReversed = (face.Orientation () == TopAbs_REVERSED);
    gp_Trsf transformation = location.Transformation ();
    for (Standard_Integer nodeIndex = 1; nodeIndex <= triangulation->NbNodes (); nodeIndex++) {
        gp_Dir normal = triangulation->Normal (nodeIndex);
        normal.Transform (transformation);
        if (isReversed) {
            onNormal (-normal.X (), -normal.Y (), -normal.Z ());
        } else {
            onNormal (normal.X (), normal.Y (), normal.Z ());
        }
    }
}

void OcctFace::EnumerateTriangles (const std::function<void (int, int, int)>& onTriangle) const
{
    if (!HasTriangulation ()) {
        return;
    }

    bool isReversed = (face.Orientation () == TopAbs_REVERSED);
    for (Standard_Integer triangleIndex = 1; triangleIndex <= triangulation->NbTriangles (); triangleIndex++) {
        Poly_Triangle triangle = triangulation->Triangle (triangleIndex);
        if (isReversed) {
            onTriangle (triangle (1) - 1, triangle (3) - 1, triangle (2) - 1);
        } else {
            onTriangle (triangle (1) - 1, triangle (2) - 1, triangle (3) - 1);
        }
    }
}

bool OcctFace::HasTriangulation () const
{
    if (triangulation.IsNull () || triangulation->NbNodes () == 0 || triangulation->NbTriangles () == 0) {
        return false;
    }
    return true;
}

UnitsMethods_LengthUnit LinearUnitToLengthUnit (ImportParams::LinearUnit linearUnit)
{
    UnitsMethods_LengthUnit lengthUnit = UnitsMethods_LengthUnit_Millimeter;
    switch (linearUnit) {
        case ImportParams::LinearUnit::Millimeter:
            return UnitsMethods_LengthUnit_Millimeter;
        case ImportParams::LinearUnit::Centimeter:
            return  UnitsMethods_LengthUnit_Centimeter;
        case ImportParams::LinearUnit::Meter:
            return UnitsMethods_LengthUnit_Meter;
        case ImportParams::LinearUnit::Inch:
            return UnitsMethods_LengthUnit_Inch;
        case ImportParams::LinearUnit::Foot:
            return UnitsMethods_LengthUnit_Foot;
        default:
            return UnitsMethods_LengthUnit_Millimeter;
    }
}

bool TriangulateShape (TopoDS_Shape& shape, const ImportParams& params)
{
    Standard_Real linDeflection = params.linearDeflection;
    Standard_Real angDeflection = params.angularDeflection;

    if (params.linearDeflectionType == ImportParams::LinearDeflectionType::BoundingBoxRatio) {
        // cadgang: face by face, leaving out unbounded ones. One untrimmed face in a PCB export made
        // the box infinite and the deflection 1e97, which meshed every part at its coarsest.
        Bnd_Box boundingBox;
        for (TopExp_Explorer ex (shape, TopAbs_FACE); ex.More (); ex.Next ()) {
            Bnd_Box faceBox;
            BRepBndLib::Add (ex.Current (), faceBox, false);
            if (!faceBox.IsVoid () && !faceBox.IsOpen () && faceBox.SquareExtent () < 1e18) boundingBox.Add (faceBox);
        }
        if (boundingBox.IsVoid ()) {
            return false;
        }

        Standard_Real xMin, yMin, zMin, xMax, yMax, zMax;
        boundingBox.Get (xMin, yMin, zMin, xMax, yMax, zMax);
        Standard_Real avgSize = ((xMax - xMin) + (yMax - yMin) + (zMax - zMin)) / 3.0;
        linDeflection = avgSize * params.linearDeflection;
        if (linDeflection < Precision::Confusion ()) {
            // use 1mm in the current unit
            double mmToUnit = UnitsMethods::GetLengthUnitScale (
                UnitsMethods_LengthUnit_Millimeter,
                LinearUnitToLengthUnit (params.linearUnit)
            );
            linDeflection = 1.0 * mmToUnit;
        }
    }

    // cadgang: parallel, and a solid at a time, then shells outside solids, then loose faces. BRepMesh
    // keeps its working model of everything it is given until done: one call on a 21k-solid PCB
    // export peaked at 30 GB (even with every solid already meshed, it still built that model).
    // The solids themselves go across the cores too (ASM's faceter takes a list of bodies, api_facet_entities; one
    // BRepMesh call is parallel only over one solid's faces, and a PCB's 14k small solids meshed on one core).
    // Each TShape once: instances share their faces, and two threads must not mesh one TFace. A solid that shares
    // an edge with another (a compsolid) stays on this thread, since BRepMesh writes its polygons onto the edge.
    auto t0 = std::chrono::steady_clock::now ();
    TopTools_IndexedMapOfShape solids;
    for (TopExp_Explorer ex (shape, TopAbs_SOLID); ex.More (); ex.Next ()) solids.Add (ex.Current ().Located (TopLoc_Location ()));
    std::unordered_map<const void*, int> edgeOwner;
    std::vector<char> shared (solids.Extent () + 1, 0);
    for (int i = 1; i <= solids.Extent (); i++) {
        for (TopExp_Explorer ex (solids (i), TopAbs_EDGE); ex.More (); ex.Next ()) {
            auto it = edgeOwner.emplace (ex.Current ().TShape ().get (), i).first;
            if (it->second != i) shared[i] = shared[it->second] = 1;
        }
    }
    std::vector<int> alone;
    for (int i = 1; i <= solids.Extent (); i++) if (!shared[i]) alone.push_back (i);
    // Each of these meshes on its own thread only: BRepMesh's own parallel pass inside a solid kept a working model
    // per face in flight and took RT v3.14 PCB1's peak from 6.6 GB to 20 GB, for no gain in time. Fewer solids than
    // cores (one big part) keep it, or that part would mesh on one core.
    const Standard_Boolean inner = (int) alone.size () < OSD_Parallel::NbLogicalProcessors ();
    std::atomic<int> meshed { 0 };   // solids done, for the loading bar
    Progress ("mesh", 0);
    OSD_Parallel::For (0, (int) alone.size (), [&](int k) {
        BRepMesh_IncrementalMesh (solids (alone[k]), linDeflection, Standard_False, angDeflection, inner);
        Progress ("mesh", ++meshed / (double) solids.Extent ());
    });
    for (int i = 1; i <= solids.Extent (); i++) {
        if (!shared[i]) continue;
        BRepMesh_IncrementalMesh (solids (i), linDeflection, Standard_False, angDeflection, Standard_True);
        Progress ("mesh", ++meshed / (double) solids.Extent ());
    }
    if (getenv ("CADGANG_OCCT_TIMING")) fprintf (stderr, "mesh %d solids (%d shared): %.2f s\n", solids.Extent (), (int) (solids.Extent () - alone.size ()),
        std::chrono::duration<double> (std::chrono::steady_clock::now () - t0).count ());
    for (TopExp_Explorer ex (shape, TopAbs_SHELL, TopAbs_SOLID); ex.More (); ex.Next ()) {
        BRepMesh_IncrementalMesh (ex.Current (), linDeflection, Standard_False, angDeflection, Standard_True);
    }
    for (TopExp_Explorer ex (shape, TopAbs_FACE, TopAbs_SHELL); ex.More (); ex.Next ()) {
        BRepMesh_IncrementalMesh (ex.Current (), linDeflection, Standard_False, angDeflection, Standard_True);
    }
    return true;
}

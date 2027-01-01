// cadgang-occt: occt-import-js's importer (importer-*.cpp, unchanged but for parallel meshing)
// built natively. Replaces its js-interface.cpp: writes every mesh to stdout as little-endian
// binary that src/core/step.js reads back into the same shape ReadStepFile returns.
//   cadgang-occt <step|iges|brep> <file> <linearDeflection bbox ratio> <angularDeflection> [instances] [progress]
// Per mesh: u32 nameLen, name, u8 hasColor [f32 r g b], u32 nVerts, f32 pos[3n], u8 hasNormals
// [f32 nrm[3n]], u32 nTris, u32 idx[3t], u32 nFaces, (u32 first, i32 last)[nFaces]. Meshes end with u32 0xFFFFFFFF.
// With `instances`, a mesh whose shape an earlier mesh already drew (a repeated part: the same TShape, placed again) is
// written without its triangles: u32 0xFFFFFFFE, u32 nameLen, name, u8 hasColor [f32 r g b], u32 the earlier mesh's index,
// f64 m[12], the rows of the rigid 3x4 that takes the earlier mesh's vertices (as written) to this one's. It keeps its
// place in the mesh count, so the tree below reads the same. Without the word the stream is as it always was.
// With `progress`, stderr says how far along it is, for the page's loading bar (importer-utils.hpp Progress): stdout is the same.
// Then the node tree js-interface.cpp returns as result.root (part names, which mesh sits in which part), depth first
// from the root: u32 nameLen, name, u32 nMeshes, u32 meshIndex[nMeshes], u32 nChildren, then each child the same way.
#include "importer-step.hpp"
#include "importer-iges.hpp"
#include "importer-brep.hpp"
#include "importer-utils.hpp"
#include <Message.hxx>
#include <Message_Messenger.hxx>
#include <Message_PrinterOStream.hxx>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <unistd.h>
#include <map>
#include <vector>

template <typename T> static void put (std::vector<char>& b, T v) { b.insert (b.end (), (char*) &v, (char*) &v + sizeof v); }

// Meshes go to onMesh in js-interface's order (a node's own, then its children's); the tree goes into `tree`.
static void walk (const NodePtr& node, const std::function<void (const Mesh&)>& onMesh, std::vector<char>& tree, uint32_t& meshCount)
{
    std::string name = node->GetName ();
    put<uint32_t> (tree, name.size ()); tree.insert (tree.end (), name.begin (), name.end ());
    std::vector<uint32_t> own;
    if (node->IsMeshNode ()) node->EnumerateMeshes ([&](const Mesh& mesh) { onMesh (mesh); own.push_back (meshCount++); });
    put<uint32_t> (tree, own.size ()); for (uint32_t i : own) put<uint32_t> (tree, i);
    std::vector<NodePtr> children = node->GetChildren ();
    put<uint32_t> (tree, children.size ());
    for (const NodePtr& child : children) walk (child, onMesh, tree, meshCount);
}

int main (int argc, char** argv)
{
    if (argc < 5) { fprintf (stderr, "usage: cadgang-occt <step|iges|brep> <file> <linDefl> <angDefl>\n"); return 2; }
    // OCCT reports to stdout ("Total number of loaded entities 668." from the IGES reader, in colour); stdout is the
    // mesh stream, so every IGES import came back unreadable. Send the messenger to stderr.
    Message::DefaultMessenger ()->RemovePrinters (STANDARD_TYPE (Message_PrinterOStream));
    Message::DefaultMessenger ()->AddPrinter (new Message_PrinterOStream ("cerr", false));
    ImporterPtr importer;
    if (!strcmp (argv[1], "iges")) importer = std::make_shared<ImporterIges> ();
    else if (!strcmp (argv[1], "brep")) importer = std::make_shared<ImporterBrep> ();
    else importer = std::make_shared<ImporterStep> ();
    const auto asked = [&](const char* word) { for (int i = 5; i < argc; i++) if (!strcmp (argv[i], word)) return true; return false; };
    reportProgress = asked ("progress");
    ImportParams params;
    params.linearDeflection = atof (argv[3]);
    params.angularDeflection = atof (argv[4]);
    Importer::Result r = importer->LoadFile (std::string (argv[2]), params);
    if (r != Importer::Result::Success) { fprintf (stderr, r == Importer::Result::FileNotFound ? "file not found\n" : "import failed\n"); return 1; }

    std::vector<char> b, tree;
    uint32_t meshCount = 0;
    std::vector<float> pos, nrm;
    std::vector<uint32_t> idx;
    std::vector<int32_t> faces;
    const bool instances = asked ("instances");
    struct First { uint32_t index; double at[12]; };
    std::map<std::pair<const void*, int>, First> firsts;   // a shape → the first mesh drawn of it, and where that one sits
    walk (importer->GetRootNode (), [&](const Mesh& mesh) {
        std::pair<const void*, int> key;
        First here { meshCount, {} };
        if (instances && mesh.GetOccurrence (key, here.at)) {
            auto it = firsts.emplace (key, here);
            if (!it.second) {
                // this placement after the first one undone: R = Rb Ra^T, t = tb - R ta (both rigid)
                const double* a = it.first->second.at; const double* c = here.at;
                double m[12];
                for (int r = 0; r < 3; r++) {
                    for (int k = 0; k < 3; k++) m[r * 4 + k] = c[r * 4] * a[k * 4] + c[r * 4 + 1] * a[k * 4 + 1] + c[r * 4 + 2] * a[k * 4 + 2];
                    m[r * 4 + 3] = c[r * 4 + 3] - (m[r * 4] * a[3] + m[r * 4 + 1] * a[7] + m[r * 4 + 2] * a[11]);
                }
                std::string name = mesh.GetName ();
                put<uint32_t> (b, 0xFFFFFFFE);
                put<uint32_t> (b, name.size ()); b.insert (b.end (), name.begin (), name.end ());
                Color c2;
                bool hasColor = mesh.GetColor (c2);
                put<uint8_t> (b, hasColor);
                if (hasColor) { put<float> (b, c2.r); put<float> (b, c2.g); put<float> (b, c2.b); }
                put<uint32_t> (b, it.first->second.index);
                for (double v : m) put<double> (b, v);
                fwrite (b.data (), 1, b.size (), stdout);
                b.clear ();
                return;
            }
        }
        pos.clear (); nrm.clear (); idx.clear (); faces.clear ();
        mesh.EnumerateFaces ([&](const Face& face) {
            uint32_t vOff = pos.size () / 3;
            int32_t tFirst = idx.size () / 3;
            face.EnumerateVertices ([&](double x, double y, double z) { pos.push_back (x); pos.push_back (y); pos.push_back (z); });
            face.EnumerateNormals ([&](double x, double y, double z) { nrm.push_back (x); nrm.push_back (y); nrm.push_back (z); });
            face.EnumerateTriangles ([&](int a, int c, int d) { idx.push_back (vOff + a); idx.push_back (vOff + c); idx.push_back (vOff + d); });
            faces.push_back (tFirst); faces.push_back ((int32_t) (idx.size () / 3) - 1);
        });
        std::string name = mesh.GetName ();
        put<uint32_t> (b, name.size ()); b.insert (b.end (), name.begin (), name.end ());
        Color c;
        bool hasColor = mesh.GetColor (c);
        put<uint8_t> (b, hasColor);
        if (hasColor) { put<float> (b, c.r); put<float> (b, c.g); put<float> (b, c.b); }
        put<uint32_t> (b, pos.size () / 3); b.insert (b.end (), (char*) pos.data (), (char*) (pos.data () + pos.size ()));
        bool hasNormals = nrm.size () == pos.size ();
        put<uint8_t> (b, hasNormals);
        if (hasNormals) b.insert (b.end (), (char*) nrm.data (), (char*) (nrm.data () + nrm.size ()));
        put<uint32_t> (b, idx.size () / 3); b.insert (b.end (), (char*) idx.data (), (char*) (idx.data () + idx.size ()));
        put<uint32_t> (b, faces.size () / 2); b.insert (b.end (), (char*) faces.data (), (char*) (faces.data () + faces.size ()));
        fwrite (b.data (), 1, b.size (), stdout);
        b.clear ();
    }, tree, meshCount);
    put<uint32_t> (b, 0xFFFFFFFF);
    b.insert (b.end (), tree.begin (), tree.end ());
    fwrite (b.data (), 1, b.size (), stdout);
    // cadgang: skip tearing down the document and its shapes at exit (the OS frees it all). _exit doesn't flush stdio,
    // so flush first or the stream comes out short.
    fflush (stdout);
    _exit (0);
}

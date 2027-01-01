#pragma once

#include <string>
#include <vector>
#include <memory>
#include <functional>

class Node;
class Importer;
using NodePtr = std::shared_ptr<const Node>;
using ImporterPtr = std::shared_ptr<Importer>;

class Color
{
public:
    Color ();
    Color (double r, double g, double b);

    double r;
    double g;
    double b;
};

class Face
{
public:
    Face ();
    virtual ~Face ();

    virtual bool HasNormals () const = 0;
    virtual bool GetColor (Color& color) const = 0;

    virtual void EnumerateVertices (const std::function<void (double, double, double)>& onVertex) const = 0;
    virtual void EnumerateNormals (const std::function<void (double, double, double)>& onNormal) const = 0;
    virtual void EnumerateTriangles (const std::function<void (int, int, int)>& onTriangle) const = 0;
};

class Mesh
{
public:
    Mesh ();
    virtual ~Mesh ();

    virtual std::string GetName () const = 0;
    virtual bool GetColor (Color& color) const = 0;
    virtual void EnumerateFaces (const std::function<void (const Face& face)>& onFace) const = 0;

    // cadgang: what this mesh is an occurrence of, for a repeated part (a screw used forty times shares one shape):
    // `key` names the shape without its placement, `at` is the placement, rows of a rigid 3x4. False when the mesh has
    // no such shape, or is placed with a mirror or a scale (its triangles are then not a rigid copy of another's).
    virtual bool GetOccurrence (std::pair<const void*, int>&, double[12]) const { return false; }
};

class Node
{
public:
    Node ();
    virtual ~Node ();

    virtual std::string GetName () const = 0;
    virtual std::vector<NodePtr> GetChildren () const = 0;

    virtual bool IsMeshNode () const = 0;
    virtual void EnumerateMeshes (const std::function<void (const Mesh&)>& onMesh) const = 0;
};

class ImportParams
{
public:
    enum class LinearUnit
    {
        Millimeter,
        Centimeter,
        Meter,
        Inch,
        Foot
    };

    enum class LinearDeflectionType
    {
        BoundingBoxRatio,
        AbsoluteValue
    };

    ImportParams ();

    LinearUnit linearUnit;
    LinearDeflectionType linearDeflectionType;
    double linearDeflection;
    double angularDeflection;
};

class Importer
{
public:
    enum class Result
    {
        Success = 0,
        FileNotFound = 1,
        ImportFailed = 2
    };

    Importer ();
    virtual ~Importer ();

    Result LoadFile (const std::string& filePath, const ImportParams& params);

    virtual Result LoadFile (const std::vector<std::uint8_t>& fileContent, const ImportParams& params) = 0;
    virtual NodePtr GetRootNode () const = 0;
};

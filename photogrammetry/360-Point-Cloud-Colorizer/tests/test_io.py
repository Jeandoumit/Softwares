"""Round-trip tests for point cloud formats. Run: python -m pytest tests/test_io.py"""

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pc360.pointcloud import PointCloud, read_point_cloud, write_point_cloud  # noqa: E402

RNG = np.random.default_rng(0)
XYZ = np.column_stack([RNG.uniform(500000, 500050, 1000), RNG.uniform(4e6, 4e6 + 50, 1000),
                       RNG.uniform(100, 110, 1000)])
RGB = RNG.integers(0, 256, (1000, 3)).astype(np.uint8)


@pytest.mark.parametrize("ext", [".las", ".laz", ".ply", ".pcd", ".xyz", ".txt", ".csv", ".pts"])
def test_roundtrip(tmp_path, ext):
    pc = PointCloud(XYZ.copy(), None, "txt", Path("mem"))
    out = write_point_cloud(pc, RGB, tmp_path / f"a{ext}")
    back = read_point_cloud(out)
    assert len(back) == len(XYZ)
    assert np.abs(back.xyz - XYZ).max() < 1e-3
    assert np.array_equal(back.rgb, RGB)


def test_las_preserves_attributes_and_drop(tmp_path):
    import laspy
    hdr = laspy.LasHeader(point_format=1, version="1.2")
    hdr.offsets, hdr.scales = XYZ.min(0), [0.001] * 3
    las = laspy.LasData(hdr)
    las.x, las.y, las.z = XYZ.T
    las.intensity = np.arange(1000, dtype=np.uint16)
    las.classification = np.full(1000, 2, np.uint8)
    las.write(str(tmp_path / "in.las"))
    pc = read_point_cloud(tmp_path / "in.las")
    keep = np.arange(1000) % 2 == 0
    write_point_cloud(pc, RGB, tmp_path / "out.las", keep=keep)
    back = laspy.read(str(tmp_path / "out.las"))
    assert len(back.points) == 500
    assert back.point_format.id == 3          # format 1 upgraded to carry RGB
    assert np.array_equal(np.asarray(back.intensity), np.arange(0, 1000, 2))
    assert (np.asarray(back.classification) == 2).all()
    assert np.array_equal((np.asarray(back.red) >> 8).astype(np.uint8), RGB[keep, 0])


def test_ply_keeps_other_properties(tmp_path):
    from plyfile import PlyData, PlyElement
    arr = np.empty(1000, dtype=[("x", "f8"), ("y", "f8"), ("z", "f8"), ("scalar_intensity", "f4"),
                                ("red", "u1"), ("green", "u1"), ("blue", "u1")])
    arr["x"], arr["y"], arr["z"] = XYZ.T
    arr["scalar_intensity"] = np.arange(1000)
    arr["red"] = arr["green"] = arr["blue"] = 7
    PlyData([PlyElement.describe(arr, "vertex")]).write(str(tmp_path / "in.ply"))
    pc = read_point_cloud(tmp_path / "in.ply")
    assert (pc.rgb == 7).all()
    write_point_cloud(pc, RGB, tmp_path / "out.ply")
    v = PlyData.read(str(tmp_path / "out.ply"))["vertex"].data
    assert np.array_equal(v["scalar_intensity"], np.arange(1000, dtype=np.float32))
    assert np.array_equal(v["red"], RGB[:, 0])


def test_e57_read(tmp_path):
    pye57 = pytest.importorskip("pye57")
    # pye57's writer stores single precision, so write local coordinates.
    loc = XYZ - XYZ.min(0)
    e = pye57.E57(str(tmp_path / "in.e57"), mode="w")
    e.write_scan_raw({"cartesianX": loc[:, 0], "cartesianY": loc[:, 1], "cartesianZ": loc[:, 2],
                      "colorRed": RGB[:, 0], "colorGreen": RGB[:, 1], "colorBlue": RGB[:, 2]})
    e.close()
    pc = read_point_cloud(tmp_path / "in.e57")
    assert len(pc) == 1000
    assert np.abs(pc.xyz - loc).max() < 1e-4
    assert np.array_equal(pc.rgb, RGB)

defmodule OdgnEdl.CompositionTest do
  use ExUnit.Case, async: true
  alias OdgnEdl.{Error, Ref}

  @moduletag :tmp_dir

  test "the inspected source and hash survive changes to includes", %{tmp_dir: dir} do
    file = Path.join(dir, "base.edl")
    File.write!(file, "def pos { x: int }\nentity gate { pos { x: 1 } }")
    source = "include 'base.edl'\noverride gate { pos { x: 2 } }"
    opts = [path: Path.join(dir, "entry.edl")]
    {:ok, snapshot} = OdgnEdl.compose(source, opts)
    File.write!(file, "entity different {}")
    {:ok, world} = OdgnEcs.open()
    on_exit(fn -> OdgnEcs.close(world) end)
    {:ok, world} = OdgnEdl.build(world, snapshot)
    assert OdgnEdl.changed?(world, source, opts)
    assert OdgnEdl.Record.hash(world) == snapshot.hash
    assert OdgnEcs.components(world, OdgnEdl.entity_named(world, "gate"))["pos"] == %{"x" => 2}
    File.rm!(file)
    refute OdgnEdl.changed?(world, snapshot)
    assert {:ok, _, :resumed} = OdgnEdl.load(world, snapshot)
    assert {:ok, _, %{updated: [], created: [], gone: []}} = OdgnEdl.migrate(world, snapshot)
  end

  test "the same symbolic reference binds to different IDs in different Worlds" do
    {:ok, snapshot} =
      OdgnEdl.compose(
        "def link { target: eid }\nentity a {} entity b {} override a { link { target: $b } }"
      )

    for n <- [0, 1] do
      {:ok, world} = OdgnEcs.open()
      if n == 1, do: OdgnEcs.create(world)
      {:ok, world} = OdgnEdl.build(world, snapshot)
      assert OdgnEcs.components(world, n + 1)["link"] == %{"target" => n + 2}
      assert %Ref{name: "b"} = hd(snapshot.entities).components["link"]["target"]
      OdgnEcs.close(world)
    end
  end

  test "missing includes have the include location" do
    assert {:error,
            %Error{diagnostics: [%{source: "root.edl", line: 2, column: 3, kind: :include}]}} =
             OdgnEdl.compose("\n  include 'absent:file'", path: "root.edl")
  end

  test "duplicate def blocks report duplicate_definition with the earlier location" do
    assert {:error,
            %Error{
              kind: :duplicate_definition,
              name: "p",
              line: 2,
              column: 5,
              related: [%{source: "<input>", line: 1, column: 5}]
            }} = OdgnEdl.compose("def p { x: int }\ndef p { x: int }\n")
  end
end

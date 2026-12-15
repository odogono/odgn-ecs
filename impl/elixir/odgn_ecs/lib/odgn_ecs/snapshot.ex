defmodule OdgnEcs.Snapshot do
  @moduledoc """
  A backend-neutral snapshot of a World's committed state at a single boundary
  (ADR 0004). Created by `OdgnEcs.snapshot/2` and loaded into an empty
  destination via `OdgnEcs.restore/3` or `OdgnEcs.fork/3`.
  """

  defstruct format: 2,
            world_id: nil,
            entities: [],
            components: [],
            data: %{},
            edl: %{
              hash: nil,
              atoms: [],
              entity_lineage: [],
              entity_scripts: [],
              deleted_names: [],
              values: []
            },
            systems: [],
            host: %{collections: %{}, items: %{}},
            ignored_custom_tables: [],
            engine: %{world_time: 0, timers: [], waiting: [], receipts: []}

  @type t :: %__MODULE__{
          format: 2,
          world_id: String.t(),
          entities: [OdgnEcs.Store.eid()],
          components: [OdgnEcs.Component.t()],
          data: %{String.t() => [{OdgnEcs.Store.eid(), map()}]},
          edl: %{
            hash: String.t() | nil,
            atoms: [OdgnEcs.Store.edl_atom()],
            entity_lineage: [{OdgnEcs.Store.eid(), [String.t()]}],
            entity_scripts: [{OdgnEcs.Store.eid(), String.t()}],
            deleted_names: [{String.t(), OdgnEcs.Store.eid()}],
            values: [{OdgnEcs.Store.eid(), %{String.t() => map()}}]
          },
          systems: [{String.t(), integer()}],
          host: %{
            collections: %{String.t() => OdgnEcs.Store.host_key_type()},
            items: %{String.t() => [{OdgnEcs.Store.host_key(), term()}]}
          },
          ignored_custom_tables: [String.t()],
          engine: %{
            world_time: integer(),
            timers: [OdgnEcs.Store.stored_timer()],
            waiting: [OdgnEcs.Store.stored_waiting()],
            receipts: [OdgnEcs.Store.engine_receipt()]
          }
        }
end

defmodule OdgnEdl.Composition do
  @moduledoc """
  An immutable EDL source snapshot. Each Entity has composed components with
  symbolic bare References and Provenance for Component blocks and properties.
  """
  alias OdgnEdl.{Atom, ComponentDef, Entity, Error, Override, References}

  defstruct [:hash, :path, :definitions, :atoms, :entities]

  @type t :: %__MODULE__{
          hash: String.t(),
          path: String.t() | nil,
          definitions: [ComponentDef.t()],
          atoms: [Atom.t()],
          entities: [Entity.t()]
        }

  @doc false
  def new(nodes, source, path) do
    defs = for %ComponentDef{} = d <- nodes, do: d
    declarations = Enum.reject(nodes, &is_struct(&1, ComponentDef))
    {layers, errors} = Enum.map_reduce(declarations, [], &layer/2)
    errors = check_duplicate_defs(defs, errors)
    {edits, subjects} = Enum.split_with(layers, &is_struct(&1, Override))
    edits = Enum.reject(edits, &(&1.name == ""))
    {named, errors} = Enum.reduce(subjects, {%{}, errors}, &declare/2)
    renames = for %Entity{was: old} = e <- subjects, old != nil, into: %{}, do: {old, e}

    errors =
      Enum.reduce(edits, errors, fn edit, acc ->
        case named[edit.name] do
          %Entity{} ->
            acc

          other ->
            related =
              case other || renames[edit.name] do
                nil -> []
                node -> [node.meta.location]
              end

            [
              Error.at(
                :missing_target,
                "No Entity declared for Override '#{edit.name}'",
                edit.meta.location,
                edit.name,
                nil,
                related
              )
              | acc
            ]
        end
      end)

    groups = Enum.group_by(edits, & &1.name)
    {atoms, entities} = Enum.split_with(subjects, &is_struct(&1, Atom))

    {atoms, {cache, errors}} =
      Enum.map_reduce(atoms, {%{}, errors}, fn atom, state ->
        inherit(atom, named, state, MapSet.new())
      end)

    {entities, errors} =
      Enum.map_reduce(entities, errors, fn e, acc ->
        {e, acc} = Enum.reduce(Map.get(groups, e.name, []), {e, acc}, &apply_edit/2)
        {e, {_, acc}} = inherit(e, named, {cache, acc}, MapSet.new())
        {e, acc}
      end)

    {entities, errors} = References.resolve(entities, errors)

    with :ok <- Error.collect(errors) do
      {:ok,
       %__MODULE__{
         hash: OdgnEdl.Migrate.hash(source),
         path: path,
         definitions: defs,
         atoms: atoms,
         entities: entities
       }}
    end
  end

  defp check_duplicate_defs(defs, errors) do
    {_seen, errors} =
      Enum.reduce(defs, {%{}, errors}, fn %ComponentDef{name: name, location: loc} = d,
                                          {seen, errors} ->
        case seen[name] do
          nil ->
            {Map.put(seen, name, d), errors}

          prev ->
            {seen,
             [
               Error.at(
                 :duplicate_definition,
                 "Component Definition '#{name}' is defined more than once",
                 loc,
                 name,
                 nil,
                 [prev.location]
               )
               | errors
             ]}
        end
      end)

    errors
  end

  defp declare(%{name: name}, {_, _} = state) when name in [nil, ""], do: state

  defp declare(%{name: name} = node, {named, errors}) do
    case named[name] do
      nil ->
        {Map.put(named, name, node), errors}

      prev ->
        {named,
         [
           Error.at(
             :duplicate_name,
             "'#{name}' is defined more than once",
             node.meta.location,
             name,
             nil,
             [prev.meta.location]
           )
           | errors
         ]}
    end
  end

  # Use the original occurrences, including Script paths before anchoring.
  defp layer(node, errors) do
    kind =
      case node do
        %Atom{} -> :atom
        %Entity{} -> :entity
        %Override{} -> :override
      end

    errors =
      if node.name == "",
        do: [
          Error.at(:empty_name, "An explicit name cannot be empty", node.meta.location, "")
          | errors
        ],
        else: errors

    {history, blocks, errors} =
      Enum.reduce(node.meta.blocks, {%{}, %{}, errors}, fn [{c, where} | props],
                                                           {history, blocks, errors} ->
        errors =
          if prev = blocks[c],
            do: [
              Error.at(:duplicate_component, "Repeated Component '#{c}'", where, node.name, [c], [
                prev.winner.location
              ])
              | errors
            ],
            else: errors

        {properties, errors} =
          Enum.reduce(props, {%{}, errors}, fn [{p, loc}, value], {properties, errors} ->
            errors =
              if prev = properties[p],
                do: [
                  Error.at(
                    :duplicate_property,
                    "Repeated property '#{c}.#{p}'",
                    loc,
                    node.name,
                    [c, p],
                    [prev.winner.location]
                  )
                  | errors
                ],
                else: errors

            winner = %{name: node.name, kind: kind, location: loc, value: value}
            {Map.put(properties, p, %{winner: winner, history: [winner]}), errors}
          end)

        original = Map.new(properties, fn {p, entry} -> {p, entry.winner.value} end)
        block = %{name: node.name, kind: kind, location: where, value: original}

        {Map.put(history, c, properties), Map.put(blocks, c, %{winner: block, history: [block]}),
         errors}
      end)

    {%{node | provenance: history, component_provenance: blocks, own: node.components}, errors}
  end

  defp apply_edit(edit, {entity, errors}) do
    conflicts =
      for {c, props} <- edit.provenance,
          {p, entry} <- props,
          %{winner: %{kind: :override} = prev} <- [entity.provenance[c][p]] do
        Error.at(
          :override_conflict,
          "Conflicting Overrides of '#{edit.name}.#{c}.#{p}'",
          entry.winner.location,
          edit.name,
          [c, p],
          [prev.location]
        )
      end

    changed = merge(entity, edit)
    {%{changed | own: changed.components}, conflicts ++ errors}
  end

  defp inherit(%Atom{name: name}, _named, {cache, _} = state, _active)
       when is_map_key(cache, name),
       do: {Map.fetch!(cache, name), state}

  defp inherit(node, named, state, active) do
    active = MapSet.put(active, node.name)
    empty = %{components: %{}, provenance: %{}, component_provenance: %{}}
    bases = Enum.zip(node.extends, node.meta.bases)

    {inherited, {cache, errors}} =
      Enum.reduce(bases, {empty, state}, fn {base, loc}, {data, state} ->
        case base_error(named[base], base, node.name, loc, active) do
          nil ->
            {parent, state} = inherit(named[base], named, state, active)
            {merge(data, parent), state}

          error ->
            {cache, errors} = state
            {data, {cache, [error | errors]}}
        end
      end)

    result = Map.merge(node, merge(inherited, node))
    cache = if is_struct(node, Atom), do: Map.put(cache, node.name, result), else: cache
    {result, {cache, errors}}
  end

  defp base_error(nil, base, name, loc, _active),
    do: Error.at(:unknown_atom, "Unknown Atom '#{base}'", loc, name)

  defp base_error(%Entity{}, base, name, loc, _active),
    do:
      Error.at(
        :invalid_extend,
        "'#{name}' cannot extend '#{base}': only atoms may be extended",
        loc,
        name
      )

  defp base_error(%Atom{}, base, name, loc, active) do
    if MapSet.member?(active, base),
      do: Error.at(:circular, "Circular Atom inheritance at '#{base}'", loc, name)
  end

  defp merge(base, extra) do
    values = Map.merge(base.components, extra.components, fn _, a, b -> Map.merge(a, b) end)

    history =
      Map.merge(base.provenance, extra.provenance, fn _, a, b ->
        Map.merge(a, b, &append_history/3)
      end)

    blocks = Map.merge(base.component_provenance, extra.component_provenance, &append_history/3)
    %{base | components: values, provenance: history, component_provenance: blocks}
  end

  defp append_history(_, prev, entry), do: %{entry | history: prev.history ++ entry.history}
end

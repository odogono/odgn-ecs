defmodule OdgnEcsTalk.Manifests do
  @moduledoc """
  Generate NorthTalk Host Manifests from composed EDL without building a World.
  """
  alias OdgnEcs.{Catalogue, Component}
  alias OdgnEcsTalk.{ManifestJSON, ManifestMessages}
  alias OdgnEdl.{Composition, Migrate, Record}

  @doc """
  Returns `{:ok, [%{owner: owner, src: relative_path, json: bytes}, ...]}`
  or `{:error, diagnostics}`. Options are `:components` (Store definitions),
  `:messages` (decoded JSON declarations), `:strict` (default false) and
  `:world_access` (`:full`, `:read_only` or `:none`).
  """
  @spec generate(Composition.t(), keyword()) :: {:ok, [map()]} | {:error, [map()]}
  def generate(%Composition{} = composition, opts \\ []) do
    strict = Keyword.get(opts, :strict, false)
    access = Keyword.get(opts, :world_access, :full)

    errors =
      if is_boolean(strict) and access in [:full, :read_only, :none],
        do: [],
        else: [%{kind: :invalid_option, message: "Invalid strict or world_access option"}]

    {messages, invalid} = ManifestMessages.parse(Keyword.get(opts, :messages, []))

    errors =
      Enum.reduce(invalid, errors, fn msg, acc ->
        [%{kind: :invalid_message, message: msg} | acc]
      end)

    {defs, errors} = definitions(composition, Keyword.get(opts, :components, []), errors)
    {bindings, errors} = bindings(composition, defs, errors)

    if errors == [] do
      all = defs |> Map.values() |> Enum.sort_by(& &1.name)

      manifests =
        for {node, owner, src} <- bindings do
          selected =
            if strict do
              Enum.filter(all, fn c ->
                Map.has_key?(node.components, c.name) or
                  (c.name == "edl_definition" and owner.kind == :entity and node.name != nil)
              end)
            end

          json = ManifestJSON.encode(owner, all, selected, messages, strict, access)
          %{owner: owner, src: src, json: json}
        end

      {:ok, manifests}
    else
      {:error, Enum.reverse(errors)}
    end
  end

  defp definitions(composition, inputs, errors) do
    {defs, errors} =
      Enum.reduce(inputs, {%{}, errors}, fn c, {defs, errors} ->
        case Catalogue.normalise_component(c) do
          {:ok, _} when is_map_key(defs, c.name) ->
            invalid(defs, errors, "Duplicate Component '#{c.name}'", nil)

          {:ok, c} ->
            {Map.put(defs, c.name, c), errors}

          {:error, e} ->
            invalid(defs, errors, e.message, nil)
        end
      end)

    defs = Map.put_new(defs, "edl_definition", Record.definition_component())

    Enum.reduce(composition.definitions, {defs, errors}, fn d, {defs, errors} ->
      with false <- d.name == "edl_definition",
           {:ok, c} <- Migrate.definition(d),
           {:ok, c} <- Catalogue.normalise_component(c),
           {:ok, _} <- Component.changes(defs[d.name] || c, c) do
        {Map.put(defs, d.name, c), errors}
      else
        true -> invalid(defs, errors, "Reserved Component 'edl_definition'", d.location)
        {:error, %{message: msg}} -> invalid(defs, errors, msg, d.location)
        {:error, msg} -> invalid(defs, errors, msg, d.location)
      end
    end)
  end

  defp invalid(defs, errors, msg, location),
    do: {defs, [%{kind: :invalid_definition, message: msg, location: location} | errors]}

  defp bindings(composition, defs, errors) do
    atoms = for atom <- composition.atoms, do: {atom, %{kind: :atom, name: atom.name}}

    entities =
      for {node, i} <- Enum.with_index(composition.entities) do
        owner =
          if node.name, do: %{kind: :entity, name: node.name}, else: %{kind: :entity, index: i}

        {node, owner}
      end

    Enum.flat_map_reduce(atoms ++ entities, errors, fn {node, owner}, errors ->
      errors =
        Enum.reduce(Enum.sort(Map.keys(node.own)), errors, fn name, acc ->
          if name == "edl_definition" or not Map.has_key?(defs, name) do
            [
              %{
                kind: :missing_definition,
                message: "Missing or reserved Component '#{name}'",
                owner: owner,
                location: node.component_provenance[name].winner.location
              }
              | acc
            ]
          else
            acc
          end
        end)

      with %{"script" => %{"src" => _}} <- node.own,
           %{value: value, location: loc} when is_binary(value) and value != "" <-
             node.provenance["script"]["src"].winner do
        case relative_script(composition.path || "<input>", loc.source, value) do
          nil ->
            {[],
             [
               %{
                 kind: :invalid_path,
                 message: "Script and entry need a common path base",
                 location: loc,
                 owner: owner
               }
               | errors
             ]}

          src ->
            {[{node, owner, src}], errors}
        end
      else
        _ -> {[], errors}
      end
    end)
  end

  # Stay in the Composition's path space, independent of the process directory.
  defp relative_script(entry, source, src) do
    target = if String.starts_with?(src, "/"), do: src, else: Path.dirname(source) <> "/" <> src

    if String.starts_with?(entry, "/") == String.starts_with?(target, "/") do
      relative(parts(Path.dirname(entry)), parts(target))
    end
  end

  defp parts(path) do
    absolute = String.starts_with?(path, "/")

    path
    |> String.split("/", trim: true)
    |> Enum.reduce([], fn
      ".", acc -> acc
      "..", [h | tail] when h != ".." -> tail
      "..", [] when absolute -> []
      part, acc -> [part | acc]
    end)
    |> Enum.reverse()
  end

  defp relative([p | from], [p | to]), do: relative(from, to)
  defp relative([".." | _], _), do: nil
  defp relative([], []), do: "."
  defp relative(from, to), do: Enum.join(List.duplicate("..", length(from)) ++ to, "/")
end

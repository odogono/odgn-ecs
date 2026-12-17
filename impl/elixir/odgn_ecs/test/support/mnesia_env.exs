defmodule OdgnEcs.MnesiaTestEnv do
  @moduledoc false
  @compile {:no_warn_undefined, :mnesia}

  def setup!(prefix \\ "odgn_ecs_mnesia", opts \\ []) do
    Mix.ensure_application!(:mnesia)

    dir = make_unique_dir!(prefix)
    _ = :mnesia.stop()
    Application.put_env(:mnesia, :dir, String.to_charlist(dir))
    :ok = :mnesia.create_schema([node()])
    :ok = :mnesia.start()
    :ok = OdgnEcs.Mnesia.ensure_tables()

    for table <- Keyword.get(opts, :extra_tables, []) do
      :ok = OdgnEcs.Mnesia.ensure_tables(table: table)
    end

    Application.put_env(:odgn_ecs, :test_mnesia_dir, dir)
    dir
  end

  def dir, do: Application.fetch_env!(:odgn_ecs, :test_mnesia_dir)

  def cleanup! do
    _ = :mnesia.stop()

    case Application.get_env(:odgn_ecs, :test_mnesia_dir) do
      nil -> :ok
      dir -> File.rm_rf!(dir)
    end
  end

  defp make_unique_dir!(prefix) do
    token = :crypto.strong_rand_bytes(12) |> Base.url_encode64(padding: false)
    dir = Path.join(System.tmp_dir!(), "#{prefix}_#{token}")

    case File.mkdir(dir) do
      :ok -> dir
      {:error, :eexist} -> make_unique_dir!(prefix)
      {:error, reason} -> raise "Failed to create Mnesia temp dir #{dir}: #{inspect(reason)}"
    end
  end
end

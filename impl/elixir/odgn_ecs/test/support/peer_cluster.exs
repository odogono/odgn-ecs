defmodule OdgnEcs.TestSupport.PeerCluster do
  @moduledoc false

  import ExUnit.Assertions

  def ensure_epmd! do
    _ = :os.cmd(~c"epmd -daemon")
    :ok
  end

  def random_token do
    :crypto.strong_rand_bytes(6) |> Base.url_encode64(padding: false) |> String.downcase()
  end

  def random_cookie do
    :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false) |> String.to_charlist()
  end

  def make_unique_dir!(prefix) do
    dir = Path.join(System.tmp_dir!(), "#{prefix}_#{random_token()}")

    case File.mkdir(dir) do
      :ok -> dir
      {:error, :eexist} -> make_unique_dir!(prefix)
      {:error, reason} -> raise "Failed to create dir #{dir}: #{inspect(reason)}"
    end
  end

  def start_peer!(name_atom, cookie_charlist, {mod, filename_charlist, bin}) do
    pa_args = Enum.flat_map(:code.get_path(), fn p -> [~c"-pa", p] end)

    args =
      [
        ~c"-setcookie",
        cookie_charlist,
        ~c"-kernel",
        ~c"inet_dist_use_interface",
        ~c"{127,0,0,1}",
        ~c"-kernel",
        ~c"prevent_overlapping_partitions",
        ~c"false"
      ] ++
        pa_args

    {:ok, peer, node} =
      :peer.start_link(%{
        name: name_atom,
        host: ~c"127.0.0.1",
        longnames: true,
        connection: :standard_io,
        shutdown: :halt,
        args: args
      })

    {:module, ^mod} =
      :peer.call(peer, :code, :load_binary, [mod, filename_charlist, bin])

    {:ok, _} = :peer.call(peer, Application, :ensure_all_started, [:odgn_ecs])
    {peer, node}
  end

  def stop_peer_safe(peer) do
    try do
      :peer.stop(peer)
    catch
      :exit, _ -> :ok
    end
  end

  def wait_for_node_down!(observer_peer, target_node, attempts \\ 200)

  def wait_for_node_down!(_observer_peer, target_node, 0) do
    flunk("Timed out waiting for #{inspect(target_node)} to disconnect")
  end

  def wait_for_node_down!(observer_peer, target_node, attempts) do
    if target_node in :peer.call(observer_peer, Node, :list, []) do
      Process.sleep(10)
      wait_for_node_down!(observer_peer, target_node, attempts - 1)
    else
      :ok
    end
  end
end

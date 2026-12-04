use crate::{DownloadError, Result};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, net::IpAddr};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum NetworkSelection {
    #[default]
    Automatic,
    Single {
        adapter: String,
    },
    Multi {
        adapters: Vec<String>,
    },
}

#[derive(Debug, Serialize)]
pub struct NetworkAdapter {
    pub id: String,
    pub name: String,
    pub address: IpAddr,
}

pub fn network_adapters() -> Result<Vec<NetworkAdapter>> {
    let mut adapters: Vec<NetworkAdapter> = if_addrs::get_if_addrs()?
        .into_iter()
        .filter(|adapter| {
            adapter.is_oper_up()
                && !adapter.is_loopback()
                && !adapter.is_link_local()
                && !adapter.ip().is_unspecified()
        })
        .map(|adapter| {
            let address = adapter.ip();
            #[cfg(windows)]
            let id = adapter.adapter_name;
            #[cfg(not(windows))]
            let id = adapter.name.clone();
            NetworkAdapter {
                id,
                name: adapter.name,
                address,
            }
        })
        .collect();
    // Choose a single source per interface. Prefer IPv4 where both families are available.
    adapters.sort_unstable_by(|a, b| {
        (&a.id, !a.address.is_ipv4(), a.address).cmp(&(&b.id, !b.address.is_ipv4(), b.address))
    });
    adapters.dedup_by(|a, b| a.id == b.id);
    adapters.sort_unstable_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
    Ok(adapters)
}

impl NetworkSelection {
    pub(crate) fn resolve(&self) -> Result<Vec<NetworkAdapter>> {
        let ids = match self {
            Self::Automatic => return Ok(Vec::new()),
            Self::Single { adapter } => std::slice::from_ref(adapter),
            Self::Multi { adapters } if (2..=8).contains(&adapters.len()) => adapters,
            Self::Multi { .. } => {
                return Err(DownloadError::Invalid(
                    "Select between two and eight different network adapters.".into(),
                ))
            }
        };
        let mut available = network_adapters()?;
        let mut addresses = HashSet::new();
        ids.iter()
            .map(|id| {
                let index = available
                    .iter()
                    .position(|adapter| &adapter.id == id)
                    .ok_or_else(|| {
                        DownloadError::Invalid(
                            "A selected network adapter is unavailable. Reconnect it and retry."
                                .into(),
                        )
                    })?;
                let adapter = available.swap_remove(index);
                if !addresses.insert(adapter.address) {
                    return Err(DownloadError::Invalid(
                        "Selected adapters must have distinct source addresses.".into(),
                    ));
                }
                Ok(adapter)
            })
            .collect()
    }

    pub fn validate(&self) -> Result<()> {
        self.resolve().map(|_| ())
    }
}

/// The bound source address applies only to sockets of the same IP family.
pub(crate) struct BoundDns(pub IpAddr);

impl Resolve for BoundDns {
    fn resolve(&self, name: Name) -> Resolving {
        let source = self.0;
        Box::pin(async move {
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|address| address.is_ipv4() == source.is_ipv4())
                .collect();
            if addresses.is_empty() {
                return Err(std::io::Error::other(
                    "The server has no address matching the selected adapter's IP family.",
                )
                .into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

pub(crate) fn matches_family(url: &url::Url, source: Option<IpAddr>) -> bool {
    match (url.host(), source) {
        (Some(url::Host::Ipv4(_)), Some(source)) => source.is_ipv4(),
        (Some(url::Host::Ipv6(_)), Some(source)) => source.is_ipv6(),
        _ => true,
    }
}

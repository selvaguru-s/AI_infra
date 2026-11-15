"use client";

import { Chip, Table } from "@heroui/react";

export type ModelRow = { public_name: string; display_name: string; family: string | null; capabilities: Record<string, boolean>; context_length: number; max_output_tokens: number | null };

const CAP_LABEL: Record<string, string> = { chat: "Chat", tools: "Tools", vision: "Vision", json: "JSON", streaming: "Streaming", embeddings: "Embeddings", reasoning: "Reasoning" };
const fmt = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

export function ModelsView({ models }: { models: ModelRow[] }) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold">Models</h1>
        <p className="text-sm text-muted">Use the <strong>ID</strong> as the <code>model</code> in your requests. Every model works through both the OpenAI and the Anthropic API shapes.</p>
      </div>
      <Table.Root>
        <Table.ScrollContainer>
          <Table.Content aria-label="Models">
            <Table.Header>
              <Table.Column id="id" isRowHeader>ID</Table.Column>
              <Table.Column id="name">Name</Table.Column>
              <Table.Column id="family">Family</Table.Column>
              <Table.Column id="caps">Capabilities</Table.Column>
              <Table.Column id="ctx">Context</Table.Column>
              <Table.Column id="out">Max output</Table.Column>
            </Table.Header>
            <Table.Body renderEmptyState={() => <span className="p-4 text-muted">No models available.</span>}>
              {models.map((m) => (
                <Table.Row key={m.public_name} id={m.public_name}>
                  <Table.Cell><code>{m.public_name}</code></Table.Cell>
                  <Table.Cell>{m.display_name}</Table.Cell>
                  <Table.Cell>{m.family ?? ""}</Table.Cell>
                  <Table.Cell>
                    <div className="flex flex-wrap gap-1">
                      {Object.entries(m.capabilities).filter(([, v]) => v).map(([k]) => (<Chip key={k} size="sm">{CAP_LABEL[k] ?? k}</Chip>))}
                    </div>
                  </Table.Cell>
                  <Table.Cell>{fmt(m.context_length)}</Table.Cell>
                  <Table.Cell>{m.max_output_tokens ? fmt(m.max_output_tokens) : ""}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table.Root>
    </div>
  );
}

/**
 * 房规面板。只有房主能打开保存（按钮在牌桌里已按 isHost 控制），
 * 服务端还会再校验一次——前端隐藏按钮只是少一次误点，不是安全边界。
 */

import { useState } from 'react';
import type { ReactElement } from 'react';
import { DEFAULT_RULES } from '@ershiyi/rules';
import type { GameRules } from './view.ts';

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="switch-row">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span>{label}</span>
        {hint && <span className="hint">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function Toggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      className={on ? 'primary' : 'ghost'}
      style={{ minWidth: 62, padding: '6px 12px', fontSize: 13 }}
      onClick={() => onChange(!on)}
    >
      {on ? '开' : '关'}
    </button>
  );
}

export function RulesPanel({
  rules,
  onClose,
  onSave,
}: {
  rules: GameRules;
  onClose: () => void;
  onSave: (r: GameRules) => void;
}): ReactElement {
  const [d, setD] = useState<GameRules>({ ...rules });
  const set = <K extends keyof GameRules>(k: K, v: GameRules[K]): void => setD((p) => ({ ...p, [k]: v }));

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <h3>房规</h3>
        <p className="hint" style={{ margin: 0 }}>
          改完要所有人重新准备才生效；牌局进行中改不了。
        </p>

        <div className="field">
          <label>牌靴副数（{d.decks} 副）</label>
          <input
            type="range"
            min={2}
            max={8}
            step={1}
            value={d.decks}
            onChange={(e) => set('decks', Number(e.target.value))}
          />
        </div>

        <div className="field">
          <label>换靴穿透率（{(d.penetration * 100).toFixed(0)}%）</label>
          <input
            type="range"
            min={0.5}
            max={0.95}
            step={0.05}
            value={d.penetration}
            onChange={(e) => set('penetration', Number(e.target.value))}
          />
        </div>

        <Row label="庄家软 17 要牌" hint="关 = S17（软 17 停），亚洲桌常见">
          <Toggle on={d.dealerHitsSoft17} onChange={(v) => set('dealerHitsSoft17', v)} />
        </Row>

        <Row label="21 点赔率">
          <select
            value={d.blackjackPayout}
            onChange={(e) => set('blackjackPayout', Number(e.target.value))}
            style={{ width: 96 }}
          >
            <option value={1.2}>6:5</option>
            <option value={1.5}>3:2</option>
            <option value={2}>2:1</option>
          </select>
        </Row>

        <Row label="允许加倍" hint="只再发一张，筹码翻倍">
          <Toggle on={d.allowDouble} onChange={(v) => set('allowDouble', v)} />
        </Row>

        <Row label="分牌后可加倍" hint="DAS">
          <Toggle on={d.doubleAfterSplit} onChange={(v) => set('doubleAfterSplit', v)} />
        </Row>

        <Row label="最多分牌次数" hint={`最多 ${d.maxSplits + 1} 手`}>
          <select
            value={d.maxSplits}
            onChange={(e) => set('maxSplits', Number(e.target.value))}
            style={{ width: 76 }}
          >
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </Row>

        <Row label="允许投降" hint="第一张牌后认输，退回一半">
          <Toggle on={d.allowSurrender} onChange={(v) => set('allowSurrender', v)} />
        </Row>

        <Row label="允许保险" hint="庄家明牌 A 时可买">
          <Toggle on={d.allowInsurance} onChange={(v) => set('allowInsurance', v)} />
        </Row>

        <Row label="分 A 只补一张">
          <Toggle on={d.splitAcesOneCard} onChange={(v) => set('splitAcesOneCard', v)} />
        </Row>

        <div className="row" style={{ gap: 8 }}>
          <div className="grow field" style={{ margin: 0 }}>
            <label>最小注</label>
            <input
              type="number"
              min={1}
              value={d.minBet}
              onChange={(e) => set('minBet', Math.max(1, Number(e.target.value) || 1))}
            />
          </div>
          <div className="grow field" style={{ margin: 0 }}>
            <label>最大注</label>
            <input
              type="number"
              min={10}
              value={d.maxBet}
              onChange={(e) => set('maxBet', Math.max(d.minBet, Number(e.target.value) || 10))}
            />
          </div>
          <div className="grow field" style={{ margin: 0 }}>
            <label>初始筹码</label>
            <input
              type="number"
              min={100}
              value={d.startChips}
              onChange={(e) => set('startChips', Math.max(100, Number(e.target.value) || 100))}
            />
          </div>
        </div>

        <div className="row" style={{ gap: 8 }}>
          <button className="ghost grow" onClick={() => setD({ ...DEFAULT_RULES })}>
            恢复默认
          </button>
          <button className="ghost grow" onClick={onClose}>
            取消
          </button>
          <button className="primary grow" onClick={() => onSave(d)}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

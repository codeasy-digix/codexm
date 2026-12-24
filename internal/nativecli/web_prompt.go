package nativecli

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/codeasy-digix/codexm/internal/jobs"
	cr "github.com/codeasy-digix/codexm/internal/runtime"
)

var leadingPromptMode = regexp.MustCompile(`^/(goal|plan)(?:[\t\r\n ]+|$)`)

type webSkill struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Scope       string `json:"scope,omitempty"`
	path        string
}

func (w *WebChat) listPromptSkills(ctx context.Context, c *webConnection, id string) ([]webSkill, error) {
	if !w.webOnly {
		return []webSkill{}, nil
	}
	thread, err := w.thread(ctx, id)
	if err != nil || thread == nil || thread.Cwd == "" {
		return nil, errors.New("이 채팅의 작업 폴더를 확인할 수 없습니다.")
	}
	cwd := thread.Cwd
	var toolHome string
	if c.memberRuntime {
		grant := assignedProject(ctx)
		if grant == nil || c.toolMember == "" || grant.toolMember() != c.toolMember || c.account != grant.Account {
			return nil, errWebMemberPermissions
		}
		cwd = grant.workspaceForThread(id, cwd)
		if cwd == "" {
			return nil, errWebMemberPermissions
		}
		toolHome, err = filepath.EvalSymlinks(memberToolsHome(w.c, c.account, c.toolMember))
		if err != nil {
			return nil, errWebMemberPermissions
		}
	}
	var response struct {
		Data []struct {
			Skills []struct {
				Name, Path, Description, ShortDescription, Scope string
				Enabled                                          bool
			}
		}
	}
	if err := c.client.Call(ctx, "skills/list", map[string]any{"cwds": []string{cwd}}, &response); err != nil {
		return nil, err
	}
	result := []webSkill{}
	seen := map[string]bool{}
	for _, project := range response.Data {
		for _, skill := range project.Skills {
			if !skill.Enabled || skill.Name == "" || skill.Path == "" {
				continue
			}
			if toolHome != "" {
				resolved, err := filepath.EvalSymlinks(skill.Path)
				if err != nil || (!strings.HasPrefix(resolved, filepath.Join(toolHome, "skills")+string(filepath.Separator)) &&
					!strings.HasPrefix(resolved, filepath.Join(toolHome, "plugins", "cache")+string(filepath.Separator))) {
					continue
				}
			}
			id := fmt.Sprintf("%x", sha256.Sum256([]byte(skill.Name+"\x00"+skill.Path)))
			if seen[id] {
				continue
			}
			seen[id] = true
			description := skill.ShortDescription
			if description == "" {
				description = skill.Description
			}
			result = append(result, webSkill{ID: id, Name: skill.Name, Description: description, Scope: skill.Scope, path: skill.Path})
		}
	}
	return result, nil
}

func (w *WebChat) preparePrompt(ctx context.Context, c *webConnection, p *webParams) error {
	if len(p.SkillIDs) == 0 {
		return nil
	}
	skills, err := w.listPromptSkills(ctx, c, p.Thread)
	if err != nil {
		return err
	}
	available := make(map[string]webSkill, len(skills))
	for _, skill := range skills {
		available[skill.ID] = skill
	}
	var mentions []string
	var parts []map[string]any
	p.selectedSkills = nil
	for _, id := range p.SkillIDs {
		skill, ok := available[id]
		if !ok {
			return errors.New("선택한 계정이나 프로젝트에 이 스킬이 없습니다. 스킬을 다시 선택해 주세요.")
		}
		delete(available, id)
		mentions = append(mentions, "$"+skill.Name)
		parts = append(parts, map[string]any{"type": "skill", "name": skill.Name, "path": skill.path})
		// The display copy is used in the web queue, so discard its path and description.
		p.selectedSkills = append(p.selectedSkills, webSkill{ID: id, Name: skill.Name})
	}
	p.nativeInput = append(cr.TextInput(p.Text+"\n\n"+strings.Join(mentions, " ")), parts...)
	return nil
}

func promptInput(p webParams) []map[string]any {
	input := p.nativeInput
	if input == nil {
		input = cr.TextInput(p.Text)
	}
	if len(p.uploads) != 0 {
		text, _ := input[0]["text"].(string)
		input = append(cr.TextInput(webUploadText(text, p.uploads)), input[1:]...)
		for _, file := range p.uploads {
			if file.image {
				input = append(input, map[string]any{"type": "localImage", "path": file.path})
			}
		}
	}
	return input
}

func normalizeWebPrompt(p *webParams) error {
	if match := leadingPromptMode.FindStringSubmatch(p.Text); match != nil {
		p.Goal = p.Goal || match[1] == "goal"
		p.Plan = p.Plan || match[1] == "plan"
		p.Text = strings.TrimSpace(p.Text[len(match[0]):])
	}
	if p.Goal && p.Plan {
		return errors.New("한 입력에서 목표와 계획 모드를 함께 시작할 수 없습니다.")
	}
	if strings.TrimSpace(p.Text) == "" {
		if p.Goal {
			return errors.New("목표로 진행할 내용을 입력해 주세요.")
		}
		if p.Plan {
			return errors.New("계획할 내용을 입력해 주세요.")
		}
		if len(p.uploads) == 0 {
			return errors.New("enter a message")
		}
		p.Text = "첨부 파일을 확인해 주세요."
	}
	if len(p.SkillIDs) > 16 {
		return errors.New("한 입력에 스킬을 16개까지 적용할 수 있습니다.")
	}
	if p.Goal && utf8.RuneCountInString(strings.TrimSpace(p.Text)) > 4000 {
		return errors.New("목표 내용은 4,000자까지 입력할 수 있습니다.")
	}
	return nil
}

func goalObjective(text string, goal bool) string {
	if goal {
		return strings.TrimSpace(text)
	}
	return ""
}

var errWebUnfinishedGoal = errors.New("이 채팅에 완료되지 않은 목표가 있습니다. 현재 목표의 내용을 확인해 주세요.")

func readGoalForChange(ctx context.Context, client *cr.Client, id, objective string) (*jobs.Goal, error) {
	current, err := client.Goal(ctx, id)
	if err != nil {
		return nil, err
	}
	if current != nil && current.Objective != objective && current.Status != "complete" {
		return nil, errWebUnfinishedGoal
	}
	return current, nil
}

// Activating a goal starts execution through the official server. Only inputs
// that also specify skills or turn settings need an explicit first turn.
func (w *WebChat) deliverGoal(ctx context.Context, owner *webInputOwner, selected *webConnection, request Request, p webParams) (any, error) {
	if err := w.verifyWebSendOwner(ctx, owner, p.Thread, owner.web == selected); err != nil {
		return nil, beforeWebInput(err)
	}
	if err := w.verifyLogin(ctx, owner.web); err != nil {
		return nil, err
	}
	objective := strings.TrimSpace(p.Text)
	current, err := readGoalForChange(ctx, owner.client, p.Thread, objective)
	if err != nil {
		return nil, err
	}
	wasPlanning := owner.web.inPlanMode(p.Thread)
	if wasPlanning {
		delivery, err := owner.delivery(ctx, p.Thread)
		if err != nil || delivery.State != "idle" {
			return nil, errWebAccountBusy
		}
	}
	extraInput := len(p.SkillIDs) != 0 || len(p.uploads) != 0 || p.Model != "" || p.Effort != "" || wasPlanning
	status := "active"
	if extraInput && (current == nil || current.Status != "active") {
		status = "paused"
	}
	var reply struct{ Goal *jobs.Goal }
	params := map[string]any{"threadId": p.Thread, "objective": objective, "status": status, "origin": "user"}
	sentAt := time.Now().UnixMilli()
	observedTurn, afterItem := owner.web.streamingReply(p.Thread)
	if err := callWebInput(ctx, owner.client, "thread/goal/set", params, &reply); err != nil {
		return nil, err
	}
	if reply.Goal == nil || reply.Goal.Objective != objective || reply.Goal.Status != status {
		return nil, errWebInputUnconfirmed
	}
	w.rememberAccount(p.Thread, owner.web.account)
	if !extraInput {
		result := map[string]any{"thread_id": p.Thread, "mode": "goal", "status": "accepted"}
		if err := w.recordWebGoalInput(p.Thread, request, objective, observedTurn, afterItem, sentAt); err != nil {
			result["goal_history_unconfirmed"] = true
		}
		return result, nil
	}
	result, err := w.deliverWebInput(ctx, owner, selected, request, p)
	if errors.Is(err, errWebInputWriterNotSent) {
		// The native goal was already acknowledged. Replaying the entire
		// submission could activate it again.
		return nil, errWebInputUnconfirmed
	}
	if err != nil {
		return nil, err
	}
	if status == "paused" {
		if err := owner.client.SetGoalStatus(ctx, p.Thread, "active", "user"); err != nil {
			// Input was acknowledged. Report the goal separately without replaying it.
			result.(map[string]any)["goal_activation_unconfirmed"] = true
			return result, nil
		}
	}
	return result, nil
}
